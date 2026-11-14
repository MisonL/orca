import { describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { join } from 'node:path'
import { openLedgerReadOnly } from '../ledger/open-ledger-readonly'
import { openLedger, type LedgerStore } from '../ledger/store'
import type { RunState } from '../ledger/types'
import type { RunExitFacts } from '../run-lifecycle'
import {
  RECONCILE_BATCH,
  STALLED_CLAIM_MINUTES,
  reconcileUnjudgedRuns,
  reportStalledClaims
} from './reconcile-unjudged'
import { createRouterRunner, type RouterRunner } from './runner'
import {
  makeRunner,
  makeStore,
  msg,
  NOW,
  seedTask,
  state,
  temporaryDirectory
} from './runner.test-support'
import { markDispatched } from './runner-runs.test-support'

/**
 * The boot reconciliation (R12-1): a run whose exit the fan-out closed while no notifier could judge
 * it — a crashed process, a notifier that threw — stays `finished` with no decision, for ever. The
 * sweep redelivers exactly the trigger the live fan-out would have, and the runner's own claim
 * dedupe is what makes "already judged" cost nothing.
 */

/** The payload `closeRunsForExitedPty` writes: the exit, as the ledger recorded it. */
function ptyExitEvent(
  code: number,
  ptyId = 'pty-1'
): { kind: 'finished' | 'failed'; payload: string } {
  return {
    kind: code === 0 ? 'finished' : 'failed',
    payload: JSON.stringify({
      source: 'pty-exit',
      ptyId,
      code,
      cause: { kind: 'exited', exitCode: code }
    })
  }
}

/** A run of `t1` that a dispatch started and reached `state`, with the events given. */
function seedRun(
  store: LedgerStore,
  runId: string,
  state: RunState,
  events: readonly { kind: 'finished' | 'failed'; payload: string }[] = []
): void {
  seedTask(store, 1)
  store.startRun({
    id: runId,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/w',
    environmentId: '/w',
    ptyId: 'pty-1',
    worktreeId: '/w'
  })
  markDispatched(store, runId)
  store.appendEvent({ runId, kind: 'prompt', payload: '{}', at: NOW })
  if (state === 'running') {
    return
  }
  for (const [index, event] of events.entries()) {
    store.finishRun(runId, state as 'finished' | 'failed', NOW, { ...event, at: NOW + index })
  }
  if (events.length === 0) {
    // An end the ledger recorded without an exit event (a recovery that gave up).
    store.finishRun(runId, state as 'finished' | 'failed', NOW, {
      kind: state === 'failed' ? 'failed' : 'finished',
      payload: '{"reason":"gave-up"}',
      at: NOW
    })
  }
}

/** A router that records what it was asked to judge and answers like a fresh claim. */
function recordingRouter(): {
  router: Pick<RouterRunner, 'submit'>
  submitted: RouterTrigger[]
} {
  const submitted: RouterTrigger[] = []
  return {
    submitted,
    router: {
      submit: async (trigger) => {
        submitted.push(trigger)
        return { handled: false, decisionId: 0, reason: 'already-settled' }
      }
    }
  }
}

describe('reconcileUnjudgedRuns', () => {
  it('redelivers the exit trigger of an ended run that has one, and only that', async () => {
    const store = makeStore()
    seedRun(store, 'r-fin', 'finished', [ptyExitEvent(0)])
    seedRun(store, 'r-fail', 'failed', [ptyExitEvent(2)])
    seedRun(store, 'r-open', 'running')
    seedRun(store, 'r-gave-up', 'finished')
    seedRun(store, 'r-human', 'needs-human', [ptyExitEvent(1)])
    const { router, submitted } = recordingRouter()

    // Two ended runs with a provable exit are re-asked; the ended run with no exit event is not,
    // and neither a running run nor a card-waiting one is touched at all.
    expect(await reconcileUnjudgedRuns({ store, router })).toEqual({
      submitted: 2,
      skipped: 1,
      deferred: 0
    })

    expect(submitted.map((trigger) => trigger.id).sort()).toEqual(
      ['run:r-fail:pty-1:exit:2', 'run:r-fin:pty-1:exit:0'].sort()
    )
    expect(submitted[0]).toMatchObject({ kind: 'run-ended', projectId: 'p1', cause: 'exited' })
    // The seeds' own dispatch decisions are the only rows: the sweep itself writes nothing.
    expect(store.listDecisions().every((decision) => decision.rule === 'dispatch-task')).toBe(true)
    expect(store.listDecisions().filter((decision) => decision.rule === 'wait')).toHaveLength(0)
  })

  it('submits the trigger with the run’s project and the exit’s cause, as the fan-out would', async () => {
    const store = makeStore()
    seedRun(store, 'r1', 'finished', [ptyExitEvent(0)])
    const { router, submitted } = recordingRouter()

    await reconcileUnjudgedRuns({ store, router })

    expect(submitted).toEqual([
      {
        kind: 'run-ended',
        id: 'run:r1:pty-1:exit:0',
        projectId: 'p1',
        runId: 'r1',
        cause: 'exited',
        exitCode: 0
      }
    ])
  })

  it('is idempotent: a run the runner already judged is claimed again and settles as already-settled', async () => {
    const store = makeStore()
    seedRun(store, 'r1', 'finished', [ptyExitEvent(0)])
    const { router, submitted } = recordingRouter()
    const exit: RunExitFacts = { id: 'pty-1', code: 0, cause: { kind: 'exited', exitCode: 0 } }
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r1',
      triggerId: `run:r1:pty-1:exit:0`,
      inputJson: JSON.stringify(exit)
    })
    store.settleDecision(claim.id, {
      rule: 'wait',
      verdictKind: 'wait',
      reason: 'judged live',
      producedJson: null,
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })

    await reconcileUnjudgedRuns({ store, router })
    expect(submitted.map((trigger) => trigger.id)).toEqual(['run:r1:pty-1:exit:0'])

    // A second boot redelivers the same id, and the real runner answers `already-settled` without
    // writing a second decision.
    const decisionsBefore = store.listDecisions().length
    const runner = createRouterRunner({
      store,
      snapshot: () => {
        throw new Error('an already-settled trigger must never reach a snapshot')
      },
      draftPlan: async () => null,
      acceptance: async () => null,
      dispatch: async () => {
        throw new Error('an already-settled trigger must never dispatch')
      },
      stopRun: async () => 'stopped'
    })
    const handled = await reconcileUnjudgedRuns({ store, router: runner })
    expect(handled.submitted).toBe(1)
    expect(store.listDecisions()).toHaveLength(decisionsBefore)
    expect(store.getDecision(claim.id)?.rule).toBe('wait')
  })

  it('goes on past a submission that throws, and returns what it did', async () => {
    const store = makeStore()
    seedRun(store, 'r-throws', 'finished', [ptyExitEvent(0)])
    seedRun(store, 'r-fine', 'failed', [ptyExitEvent(3)])
    const submitted: string[] = []
    const failures: { message: string; error: unknown }[] = []

    const summary = await reconcileUnjudgedRuns({
      store,
      router: {
        submit: async (trigger) => {
          submitted.push(trigger.id)
          if (trigger.id.startsWith('run:r-throws:')) {
            throw new Error('the ledger is busy')
          }
          return { handled: false, decisionId: 0, reason: 'already-settled' }
        }
      },
      reportFailure: (message, error) => failures.push({ message, error })
    })

    expect(submitted).toHaveLength(2)
    expect(summary).toEqual({ submitted: 2, skipped: 0, deferred: 0 })
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({
      message: expect.stringContaining('run r-throws'),
      error: new Error('the ledger is busy')
    })
  })

  it('counts a run whose event read throws as skipped and keeps going', async () => {
    const directory = temporaryDirectory('steward-reconcile-')
    const store = openLedger(join(directory, 'ledger.db'))
    try {
      seedRun(store, 'r-broken', 'finished', [ptyExitEvent(0)])
      seedRun(store, 'r-ok', 'finished', [ptyExitEvent(0)])
    } finally {
      store.close()
    }
    const snapshot = openLedgerReadOnly(join(directory, 'ledger.db'))
    try {
      // The reader shape the boot has when it reads a snapshot: a real `LedgerReader`, with one
      // run's events made unreadable — a damaged page reads exactly like any other SQLite failure.
      const findRouterDispatchRun = snapshot.findRouterDispatchRun.bind(snapshot)
      const broken = Object.assign(snapshot, {
        findRouterDispatchRun: (runId: string) => {
          if (runId === 'r-broken') {
            throw new Error('disk')
          }
          return findRouterDispatchRun(runId)
        }
      })
      const { router, submitted } = recordingRouter()
      expect(await reconcileUnjudgedRuns({ store: broken, router })).toEqual({
        submitted: 1,
        skipped: 1,
        deferred: 0
      })
      expect(submitted.map((trigger) => trigger.id)).toEqual(['run:r-ok:pty-1:exit:0'])
    } finally {
      snapshot.close()
    }
  })

  it('leaves a run that is not the router’s dispatch alone, and writes nothing for it', async () => {
    const store = makeStore()
    // A planned run first: `seedTask` only creates its task when the project has none.
    seedRun(store, 'r-planned', 'finished', [ptyExitEvent(0)])
    // A session started by hand: its task row carries no plan, so no `run-ended` question of it can
    // end in anything but a card. The first start after an upgrade must not write one per run.
    store.createTask({ id: 'manual', projectId: 'p1', goal: 'g', acceptance: 'a' })
    store.startRun({
      id: 'r-manual',
      taskId: 'manual',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w',
      ptyId: 'pty-9',
      worktreeId: '/w'
    })
    store.finishRun('r-manual', 'finished', NOW, { ...ptyExitEvent(0), at: NOW })
    const { router, submitted } = recordingRouter()

    expect(await reconcileUnjudgedRuns({ store, router })).toEqual({
      submitted: 1,
      skipped: 1,
      deferred: 0
    })
    expect(submitted.map((trigger) => trigger.id)).toEqual(['run:r-planned:pty-1:exit:0'])
  })

  it('re-asks a run the real dispatch writer started', async () => {
    // No fixture here on purpose: the `started` payload and `produced.dispatch` are the ones the
    // production writer makes, so renaming either key cannot leave the sweep green in tests while it
    // never matches in the app. `markDispatched` stays the shorthand for the other cases.
    const r = makeRunner()
    const outcome = await r.submit(msg('m-e2e'))
    expect(outcome).toMatchObject({ handled: true, rule: 'dispatch-task' })
    const store = state.store
    const run = store.listRuns()[0]
    expect(run).toBeDefined()
    store.finishRun(run.id, 'finished', NOW, {
      ...ptyExitEvent(0, 'pty-9'),
      at: NOW
    })
    const { router, submitted } = recordingRouter()

    expect(await reconcileUnjudgedRuns({ store, router })).toMatchObject({ submitted: 1 })
    expect(submitted.map((trigger) => trigger.id)).toEqual([`run:${run.id}:pty-9:exit:0`])
  })

  it('leaves a hand-started run alone even when its task carries a plan', async () => {
    // The plan is not the criterion: only a `started` event that names a dispatching decision is.
    // A person's session on a planned task was never the router's to judge, so the first start after
    // an upgrade must not retry it or write a card about it.
    const store = makeStore()
    seedTask(store, 1)
    store.startRun({
      id: 'r-hand',
      taskId: 't1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w',
      ptyId: 'pty-hand',
      worktreeId: '/w'
    })
    store.appendEvent({ runId: 'r-hand', kind: 'prompt', payload: '{}', at: NOW })
    store.finishRun('r-hand', 'finished', NOW, { ...ptyExitEvent(0, 'pty-hand'), at: NOW })
    const { router, submitted } = recordingRouter()

    expect(await reconcileUnjudgedRuns({ store, router })).toEqual({
      submitted: 0,
      skipped: 1,
      deferred: 0
    })
    expect(submitted).toHaveLength(0)
  })

  it('answers `deferred` for what is past the per-boot batch, and re-asks it on the next start', async () => {
    const store = makeStore()
    for (let index = 0; index < RECONCILE_BATCH + 1; index += 1) {
      seedRun(store, `r-${String(index)}`, 'finished', [ptyExitEvent(0)])
    }
    const first = recordingRouter()
    expect(await reconcileUnjudgedRuns({ store, router: first.router })).toEqual({
      submitted: RECONCILE_BATCH,
      skipped: 0,
      deferred: 1
    })
    expect(RECONCILE_BATCH).toBe(50)

    // Nothing was written for the one left over: the next start meets it again.
    const second = recordingRouter()
    expect(await reconcileUnjudgedRuns({ store, router: second.router })).toMatchObject({
      submitted: RECONCILE_BATCH,
      deferred: 1
    })
    expect(second.submitted).not.toContain(first.submitted.at(0)?.id)
  })

  it('answers an empty sweep for an empty ledger', async () => {
    const { router, submitted } = recordingRouter()
    expect(await reconcileUnjudgedRuns({ store: makeStore(), router })).toEqual({
      submitted: 0,
      skipped: 0,
      deferred: 0
    })
    expect(submitted).toHaveLength(0)
  })
})

describe('reportStalledClaims', () => {
  /** When a decision was claimed, read back from the ledger itself. */
  function claimedAt(store: LedgerStore, id: number): number {
    return store.getDecision(id)?.at ?? 0
  }

  it('turns a claim that never settled into one card, and never repeats it', () => {
    const store = makeStore()
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'message:p1:lost',
      inputJson: '{}'
    })
    const now = claimedAt(store, claim.id) + (STALLED_CLAIM_MINUTES + 1) * 60_000
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(reportStalledClaims({ store, now })).toEqual({ reported: 1, alreadyReported: 0 })
    const cards = store.listProjectEvents('p1').filter((event) => event.kind === 'router-error')
    expect(cards).toHaveLength(1)
    expect(cards[0].dedupeKey).toBe(`stalled-claim:${String(claim.id)}`)
    expect(error).toHaveBeenCalled()

    // The next boot sees the same claim: one card per claim, however many starts see it.
    expect(reportStalledClaims({ store, now: now + 60_000 })).toEqual({
      reported: 0,
      alreadyReported: 1
    })
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')).toHaveLength(1)
    // And nothing was replayed: the claim is untouched, so the ledger still says it is stuck.
    expect(store.getDecision(claim.id)?.stage).toBe('pending')
  })

  it('leaves a fresh claim, an applied one and a recent end alone', () => {
    const store = makeStore()
    const fresh = store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'message:p1:fresh',
      inputJson: '{}'
    })
    const applied = store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'message:p1:done',
      inputJson: '{}'
    })
    store.settleDecision(applied.id, {
      rule: 'wait',
      verdictKind: 'wait',
      reason: '',
      producedJson: null,
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })

    // Ten minutes is the threshold, not hours: a claim this young may still be a running judgement.
    const now = Math.max(claimedAt(store, fresh.id), claimedAt(store, applied.id))
    expect(reportStalledClaims({ store, now })).toEqual({
      reported: 0,
      alreadyReported: 0
    })
    expect(store.listProjectEvents('p1')).toEqual([])
  })
})

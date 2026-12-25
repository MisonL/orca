/**
 * What the settlement owes after it ends a run (M5 §4.11): one question to the router. The kill is the
 * only process fact some runs ever get — the host's exit event can be missing entirely — so if this
 * file's subject does not ask, nobody will: `observeRunExit` notifies only runs still open, and the boot
 * sweep skips any run whose exit it cannot read.
 *
 * The ask is deliberately not look-only, and it is handed in rather than read off a module global, the
 * way `reconcile-unjudged.ts` takes its `router`. A settlement that could not name who answers would be
 * the bug this exists to close, so the parameter is required.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stewardReportPath } from '../dispatch/dispatch-plan'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import {
  buildRunEndedTrigger,
  closeRunsForExitedPty,
  observeRunExit,
  setRunExitNotifier
} from '../run-lifecycle'
import { setLedger } from '../ledger/ledger-singleton'
import type { LedgerStore } from '../ledger/store'
import {
  git,
  makeRunner,
  makeStore,
  NOW,
  state,
  temporaryDirectory
} from '../router/runner.test-support'
import { markDispatched } from '../router/runner-runs.test-support'
import { reconcileUnjudgedRuns } from '../router/reconcile-unjudged'
import type { StopAdmission, StopAndSettleInput } from './stop-and-settle'
import { stopAndSettle } from './stop-and-settle'
import { watchdogCardKey } from './watchdog-scan'

type Seed = {
  runId: string
  look?: boolean
  dispatched?: boolean
  /** A repository the judge can read: without one, no report can be accepted. */
  cwd?: string
  baseSha?: string
  planCriterion?: string
}

/** A running run with the task row a watchdog pass reads; `dispatched` is the router's own claim. */
function seedRunning(store: LedgerStore, input: Seed): void {
  store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
  store.createTask({
    id: 't1',
    projectId: 'p1',
    goal: 'g',
    acceptance: 'a',
    // The plan the judge settles against. Without `acceptanceJson` the run ends unplanned and the
    // router hands it to a person instead of concluding it (runner-settlement.ts).
    acceptanceJson: JSON.stringify({
      criteria: [input.planCriterion ?? 'pnpm test passes'],
      readonly: input.look === true
    }),
    attemptCount: 1,
    ...(input.look === true ? { source: 'look-around' } : {})
  })
  store.startRun({
    id: input.runId,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: input.cwd ?? '/w',
    environmentId: input.cwd ?? '/w',
    ptyId: 'pty-1',
    worktreeId: 'w1',
    ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha })
  })
  if (input.dispatched !== false) {
    markDispatched(store, input.runId)
  }
}

function settle(
  store: LedgerStore,
  stop: () => Promise<StopAdmission>,
  asks: RouterTrigger[],
  reason: StopAndSettleInput['reason'] = 'look-timeout'
): Promise<unknown> {
  return stopAndSettle({
    store,
    run: store.listRuns()[0],
    at: NOW,
    reason,
    detail: 'the run used its awake window',
    cardKey: watchdogCardKey,
    reask: (trigger) => {
      asks.push(trigger)
      return Promise.resolve({ handled: true, decisionId: 0, reason: 'submitted' })
    },
    stop
  })
}

const killed = (): Promise<StopAdmission> => Promise.resolve({ stopped: true, ptyKilled: true })
const refused = (): Promise<StopAdmission> => Promise.resolve({ stopped: false, kind: 'failed' })
const live = (): Promise<StopAdmission> =>
  Promise.resolve({ stopped: true, ptyKilled: false, ptyStopVerdict: 'live' })
const unverifiable = (): Promise<StopAdmission> =>
  Promise.resolve({ stopped: true, ptyKilled: false, ptyStopVerdict: 'unverifiable' })

/** The host's own exit, as `observeRunExit` receives it: a status, and a cause that proves an ending. */
const exitFacts = { id: 'pty-1', code: 0, cause: { kind: 'operator_close' } as const }

afterEach(() => {
  vi.restoreAllMocks()
  // Restored here, not at the end of a case: a red assertion must not leave a notifier wired to a
  // closed store, which would make the next failure look like a different bug.
  setRunExitNotifier(null)
  setLedger(null)
})

describe('the question a proven kill asks (M5 §4.11)', () => {
  it('asks once, in the shape the run-ended contract fixes', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const asks: RouterTrigger[] = []

    const outcome = await settle(store, killed, asks)

    expect(outcome).toEqual({ kind: 'settled-failed' })
    expect(store.getRun('r1')?.state).toBe('failed')
    // Written as literals on purpose: an expectation that interpolates the same constant the code
    // uses would still pass if that constant were renamed to something the ruleset does not accept.
    expect(asks).toEqual([
      {
        kind: 'run-ended',
        id: 'run:r1:pty-1:cause:watchdog-terminated',
        projectId: 'p1',
        runId: 'r1',
        cause: 'watchdog-terminated',
        exitCode: null
      }
    ])
    store.close()
  })

  it('asks for a worker killed for going silent too, since the loss is not limited to look', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'w1' })
    const asks: RouterTrigger[] = []

    // The stall watchdog's own reason and card path: a worker, no override card.
    await settle(store, killed, asks, 'silent')

    // Narrowed on the discriminant, not asserted away: `runId` exists only on the `run-ended` variant,
    // and what this case claims is that the re-ask is a run-ended question about THIS run.
    expect(asks.map((ask) => (ask.kind === 'run-ended' ? ask.runId : `other:${ask.kind}`))).toEqual(
      ['w1']
    )
    store.close()
  })

  it('asks nobody when the host reported an exit while the stop was in flight', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const asks: RouterTrigger[] = []
    // Tonight's shape on the test box: the run is closed by the observer — which already asked the
    // router about it — before the settlement's answer comes back.
    const stop = async (): Promise<StopAdmission> => {
      closeRunsForExitedPty(store, exitFacts, NOW)
      return { stopped: true, ptyKilled: true }
    }

    const outcome = await settle(store, stop, asks)

    expect(outcome).toEqual({ kind: 'settled-failed' })
    expect(asks).toEqual([])
    store.close()
  })

  it('asks nobody for a run that already has a result row behind it', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const asks: RouterTrigger[] = []
    // The belt-and-braces gate: a settlement replayed for a run somebody already concluded must not
    // spend a second permanent claim on it.
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r1',
      triggerId: 'ending:r1',
      inputJson: '{}'
    })
    store.settleAcceptance({
      decisionId: claim.id,
      outcome: {
        runId: 'r1',
        taskId: 't1',
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: NOW
      }
    })

    await settle(store, killed, asks)

    expect(asks).toEqual([])
    store.close()
  })

  it('leaves a session the router never dispatched alone, exactly as the boot sweep does', async () => {
    const store = makeStore()
    // A hand-started terminal: its task row exists, but no `started` event names a dispatch decision.
    // The clause's other half — no task row at all — cannot be seeded here: the store exposes no task
    // delete, and `findRouterDispatchRun` joins on the task row anyway, so this case covers both halves
    // of `stop-and-settle.ts`'s ownership clause rather than one of them alone.
    seedRunning(store, { runId: 'h1', dispatched: false })
    const asks: RouterTrigger[] = []

    await settle(store, killed, asks, 'silent')

    expect(asks).toEqual([])
    store.close()
  })

  it.each([
    ['a stop the host proved alive', live, { kind: 'still-live', card: 'stop-unconfirmed' }],
    ['a kill it could not prove', unverifiable, { kind: 'await-exit' }]
  ] as const)('asks nobody about %s, which ended nothing yet', async (_name, stop, expected) => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const asks: RouterTrigger[] = []

    const outcome = await settle(store, stop, asks)

    expect(outcome).toEqual(expected)
    expect(store.getRun('r1')?.state).toBe('running')
    expect(asks).toEqual([])
    store.close()
  })

  it('asks nobody when the stop was refused, nor for a run that had already ended', async () => {
    const refusedStore = makeStore()
    seedRunning(refusedStore, { runId: 'r1', look: true })
    const refusedAsks: RouterTrigger[] = []
    expect(await settle(refusedStore, refused, refusedAsks)).toEqual({ kind: 'refused' })
    expect(refusedAsks).toEqual([])
    refusedStore.close()

    const endedStore = makeStore()
    seedRunning(endedStore, { runId: 'r2', look: true })
    endedStore.finishRun('r2', 'failed', NOW, {
      kind: 'failed',
      payload: '{"reason":"operator stop"}',
      at: NOW
    })
    const endedAsks: RouterTrigger[] = []
    expect(await settle(endedStore, killed, endedAsks)).toEqual({ kind: 'already-ended' })
    expect(endedAsks).toEqual([])
    endedStore.close()
  })

  it('says which run it could not ask about when the router refuses the question', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const outcome = await stopAndSettle({
      store,
      run: store.listRuns()[0],
      at: NOW,
      reason: 'look-timeout',
      detail: 'the run used its awake window',
      cardKey: watchdogCardKey,
      reask: () => Promise.reject(new Error('router disposed')),
      stop: killed
    })

    expect(outcome).toEqual({ kind: 'settled-failed' })
    await vi.waitFor(() => {
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('re-ask of killed run r1 failed'),
        expect.any(Error)
      )
    })
    store.close()
  })
  it('still asks when an exit arrived first without proving the ending (boundary, §4.11 ①)', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const liveAsks: RouterTrigger[] = []
    const asks: RouterTrigger[] = []
    setLedger(store)
    setRunExitNotifier((run, exit) => {
      liveAsks.push(buildRunEndedTrigger(run, exit))
    })
    // The one shape where the settlement's question is a second question about one ending: the host
    // reports an exit that proves nothing (`runStateForExit` answers null), so no `pty-exit` event is
    // written, the run stays in flight, and the gate below reads nothing — yet the observer has asked.
    observeRunExit({ id: 'pty-1', code: 0, cause: { kind: 'unknown', reason: 'stop_unverified' } })
    expect(liveAsks.map((ask) => ask.id)).toEqual(['run:r1:pty-1:cause:unknown'])
    expect(store.getRun('r1')?.state).toBe('running')

    await settle(store, killed, asks)

    // Characterisation, not approval: two different ids for one kill means two permanent claims and,
    // for a worker, a second verdict able to rewrite the outcome. Measured frequency on the test box is
    // 0 of 38, which is why it is a registered boundary rather than a blocker; if a later batch teaches
    // the settlement to see the notification, THIS is the case that must change, deliberately.
    expect(asks.map((ask) => ask.id)).toEqual(['run:r1:pty-1:cause:watchdog-terminated'])
    store.close()
  })

  it('keeps a run the settlement already ended out of the exit notification', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    setLedger(store)
    const noticed: string[] = []
    setRunExitNotifier((run) => {
      noticed.push(run.id)
    })
    const asks: RouterTrigger[] = []

    await settle(store, killed, asks)
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(asks.map((ask) => ask.id)).toEqual(['run:r1:pty-1:cause:watchdog-terminated'])

    // The invariant the re-ask is built on, in the one shape nothing else exercises: the run is
    // already terminal when the exit arrives, so `notifyRunExit`'s open-run filter must keep it
    // silent. Drop that filter and this notifies a second question with a different id, and the run
    // is judged twice — the re-ask above is what the exit would otherwise have been waiting for.
    // The live counterpart of this assertion — the same call, with the run still open, does notify —
    // is the boundary case above, so an unwired notifier cannot make this one pass by accident.
    observeRunExit(exitFacts)
    expect(noticed).toEqual([])
    expect(closeRunsForExitedPty(store, exitFacts, NOW)).toEqual([])
  })

  it('says so when the ledger cannot answer what the run still needs', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const asks: RouterTrigger[] = []
    const unreadable = new Proxy(store, {
      get(target, key, receiver) {
        if (key === 'getOutcome') {
          return () => {
            throw new Error('disk unreadable')
          }
        }
        const value = Reflect.get(target, key, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      stopAndSettle({
        store: unreadable,
        run: store.listRuns()[0],
        at: NOW,
        reason: 'look-timeout',
        detail: 'the run used its awake window',
        cardKey: watchdogCardKey,
        reask: (trigger) => {
          asks.push(trigger)
          return Promise.resolve('queued')
        },
        stop: killed
      })
    ).resolves.toEqual({ kind: 'settled-failed' })

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('could not read what killed run r1 still needs'),
      expect.any(Error)
    )
    expect(asks).toEqual([])
    store.close()
  })

  it('says so when the router throws on the way in, and the settlement still concludes', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const outcome = await stopAndSettle({
      store,
      run: store.listRuns()[0],
      at: NOW,
      reason: 'look-timeout',
      detail: 'the run used its awake window',
      cardKey: watchdogCardKey,
      reask: () => {
        throw new Error('runner shutting down')
      },
      stop: killed
    })

    expect(outcome).toEqual({ kind: 'settled-failed' })
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('could not submit the re-ask for killed run r1'),
      expect.any(Error)
    )
    store.close()
  })
})

describe('the router that answers the ask, end to end', () => {
  it('judges a killed look whose host never reports an exit, and asks nothing more at boot', async () => {
    // `makeRunner` owns its store and closes its snapshot over it, so the run must be seeded on that
    // same handle: `state.store` is what the judge will read back.
    const runner = makeRunner()
    const store = state.store
    // A real repository and an acceptable report are the only way the judge can answer
    // `evidence-passed` (`completion.ts`: no commands, or no recorded SHA, means refusal). The worker
    // finished its work before the watchdog killed it — that evidence is what this re-ask rescues.
    const repo = temporaryDirectory('steward-reask-repo-')
    git(repo, ['init', '-q'])
    git(repo, ['config', 'user.email', 'steward@example.test'])
    git(repo, ['config', 'user.name', 'Steward Test'])
    git(repo, ['config', 'commit.gpgsign', 'false'])
    writeFileSync(join(repo, 'seed.ts'), '0\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'seed'])
    const baseSha = git(repo, ['rev-parse', 'HEAD'])
    mkdirSync(dirname(join(repo, 'src/a.ts')), { recursive: true })
    writeFileSync(join(repo, 'src/a.ts'), '1\n')
    git(repo, ['add', 'src/a.ts'])
    git(repo, ['commit', '-q', '-m', 'work'])
    seedRunning(store, { runId: 'r1', look: true, cwd: repo, baseSha })
    store.appendEvent({
      runId: 'r1',
      kind: 'command',
      payload: JSON.stringify({ command: 'pnpm test', exitCode: 0 }),
      at: NOW
    })
    const reportPath = stewardReportPath(repo, 'r1')
    mkdirSync(dirname(reportPath), { recursive: true })
    writeFileSync(
      reportPath,
      JSON.stringify({
        runId: 'r1',
        summary: 'what the look found',
        commands: [{ command: 'pnpm test', exitCode: 0 }],
        risks: ''
      })
    )

    const outcome = await stopAndSettle({
      store,
      run: store.listRuns()[0],
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look was still running after 30 minutes awake',
      cardKey: watchdogCardKey,
      reask: (trigger) => runner.submit(trigger),
      stop: killed
    })
    // The judgement is queued behind the runner's single chain, so it is not written yet here.
    expect(outcome).toEqual({ kind: 'settled-failed' })

    // The chain spawns git for the evidence read, so this is not a microtask: give it a real budget
    // instead of `waitFor`'s one second, or a loaded machine turns a passing change into a failure.
    await vi.waitFor(
      () => {
        expect(store.getOutcome('r1')?.outcome).toBe('evidence-passed')
      },
      { timeout: 20_000, interval: 50 }
    )
    expect(store.listEvents('r1').some((e) => e.kind === 'report')).toBe(true)
    const ends = store
      .listDecisions({ projectId: 'p1' })
      .filter((decision) => decision.triggerId.startsWith('run:'))
    expect(ends.map((d) => d.triggerId)).toEqual(['run:r1:pty-1:cause:watchdog-terminated'])

    // A look owes nobody a card and nobody a replacement (A-M5-7, A-M5-8) — and that now has to hold on
    // this path too, because the re-ask is a judgement the exit observer used to be the only way to make.
    // Asserting the ledger's own shape rather than a filtered count: a `dispatch-task` rule would be
    // excluded by a filter and a replacement run would hide inside the decision tally.
    expect(store.listRuns()).toHaveLength(1)
    expect(store.listProjectEvents('p1').map((e) => e.kind)).not.toContain('decision-pending')
    expect(store.listProjectEvents('p1').map((e) => e.kind)).not.toContain('router-error')

    // Deliver the exit the host might still send, *before* the sweep runs: only then does "nothing
    // further to ask" test the invariant instead of an ordering accident. A terminal run cannot take a
    // `pty-exit` event at all — `closeRunsForExitedPty` walks `listOpenRuns()` — so the sweep, which
    // reads the same projection, has no process fact to build a second question from.
    expect(closeRunsForExitedPty(store, exitFacts, NOW)).toEqual([])
    const handled = await reconcileUnjudgedRuns({ store, router: { submit: runner.submit } })
    expect(handled.submitted).toBe(0)
    expect(
      store
        .listDecisions({ projectId: 'p1' })
        .filter((decision) => decision.triggerId.startsWith('run:'))
    ).toHaveLength(1)
    store.close()
  })
})

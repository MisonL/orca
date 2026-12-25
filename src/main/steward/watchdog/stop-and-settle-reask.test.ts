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
import type { RouterTrigger } from '../../shared/steward-m3-types'
import { closeRunsForExitedPty } from '../run-lifecycle'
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

    expect(asks.map((ask) => ask.runId)).toEqual(['w1'])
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

    await vi.waitFor(() => {
      expect(store.getOutcome('r1')?.outcome).toBe('evidence-passed')
    })
    expect(store.listEvents('r1').some((e) => e.kind === 'report')).toBe(true)
    const asks = store
      .listDecisions({ projectId: 'p1' })
      .filter((decision) => decision.triggerId === 'run:r1:pty-1:cause:watchdog-terminated')
    expect(asks).toHaveLength(1)

    // The boot sweep must find nothing further to ask: an exit the host never sent cannot be read,
    // and `reconcileUnjudgedRuns` leaves a run with no recorded exit alone. A late exit after the
    // settlement cannot write a `pty-exit` event either — `closeRunsForExitedPty` only closes runs
    // still open — so this single judgement is the whole ending.
    const handled = await reconcileUnjudgedRuns({ store, router: { submit: runner.submit } })
    expect(handled.submitted).toBe(0)
    expect(closeRunsForExitedPty(store, exitFacts, NOW)).toEqual([])
    expect(
      store.listDecisions({ projectId: 'p1' }).filter((d) => d.rule !== 'dispatch-task')
    ).toHaveLength(1)
    store.close()
  })
})

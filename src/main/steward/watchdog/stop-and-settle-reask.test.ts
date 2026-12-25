/**
 * What the settlement owes after it ends a run (M5 §4.11): a judgement. The kill is the only process
 * fact some runs ever get — the host's exit event can be missing entirely — so if the settlement does
 * not ask, nobody will: `observeRunExit` only notifies runs that are still open, and the boot sweep
 * skips any run whose exit it cannot read.
 *
 * The ask is deliberately not look-only. A worker run killed by the stall watchdog loses its evidence
 * exactly the same way; the test box just happened to catch the look doing it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LedgerStore } from '../ledger/store'
import { makeStore, NOW } from '../router/runner.test-support'
import { WATCHDOG_REASK_CAUSE, setWatchdogReaskSubmit } from '../router/watchdog-reask'
import type { StopAdmission } from './stop-and-settle'
import { stopAndSettle } from './stop-and-settle'
import { watchdogCardKey } from './watchdog-scan'

/** A running run; `look` marks its task with the look's source. */
function seedRunning(store: LedgerStore, input: { runId: string; look?: boolean }): void {
  store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
  store.createTask({
    id: 't1',
    projectId: 'p1',
    goal: 'g',
    acceptance: 'a',
    attemptCount: 1,
    ...(input.look === true ? { source: 'look-around' } : {})
  })
  store.startRun({
    id: input.runId,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/w',
    environmentId: '/w',
    ptyId: 'pty-1',
    worktreeId: 'w1'
  })
}

function settle(store: LedgerStore, stop: () => Promise<StopAdmission>): Promise<unknown> {
  const run = store.listRuns()[0]
  return stopAndSettle({
    store,
    run,
    at: NOW,
    reason: 'look-timeout',
    detail: 'the run used its awake window',
    cardKey: watchdogCardKey,
    stop
  })
}

const killed = (): Promise<StopAdmission> => Promise.resolve({ stopped: true, ptyKilled: true })
const live = (): Promise<StopAdmission> =>
  Promise.resolve({ stopped: true, ptyKilled: false, ptyStopVerdict: 'live' })
const unverifiable = (): Promise<StopAdmission> =>
  Promise.resolve({ stopped: true, ptyKilled: false, ptyStopVerdict: 'unverifiable' })

afterEach(() => {
  setWatchdogReaskSubmit(null)
  vi.restoreAllMocks()
})

describe('the judgement a proven kill owes (M5 §4.11)', () => {
  it('re-asks the judgement for a look the cap killed', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const submit = vi.fn(() => Promise.resolve('queued'))
    setWatchdogReaskSubmit(submit)

    const outcome = await settle(store, killed)

    expect(outcome).toEqual({ kind: 'settled-failed' })
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit.mock.calls[0][0]).toMatchObject({
      kind: 'run-ended',
      runId: 'r1',
      cause: WATCHDOG_REASK_CAUSE
    })
    store.close()
  })

  it('re-asks for an ordinary worker run too, since the loss is not limited to look', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'w1' })
    const submit = vi.fn(() => Promise.resolve('queued'))
    setWatchdogReaskSubmit(submit)

    await settle(store, killed)

    expect(submit).toHaveBeenCalledTimes(1)
    store.close()
  })

  it('asks nobody for a stop the host proved alive, which ended nothing', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const submit = vi.fn(() => Promise.resolve('queued'))
    setWatchdogReaskSubmit(submit)

    const outcome = await settle(store, live)

    expect(outcome).toEqual({ kind: 'still-live', card: 'stop-unconfirmed' })
    expect(store.getRun('r1')?.state).toBe('running')
    expect(submit).not.toHaveBeenCalled()
    store.close()
  })

  it('waits for the exit it did not prove, and leaves that run to the live path', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const submit = vi.fn(() => Promise.resolve('queued'))
    setWatchdogReaskSubmit(submit)

    const outcome = await settle(store, unverifiable)

    // Mutation: re-ask here and the ledger judges a run whose process may still be working, while the
    // exit that proves the ending is still on its way to settle it a second time.
    expect(outcome).toEqual({ kind: 'await-exit' })
    expect(store.getRun('r1')?.state).toBe('running')
    expect(submit).not.toHaveBeenCalled()
    store.close()
  })
})

/**
 * The judgement a watchdog kill owes but the exit observer will never deliver (M5 §4.11).
 *
 * `stopAndSettle` ends the run it proved dead, and the router's only other wake-up is
 * `observeRunExit`, which asks about runs that are still open. So when the host's exit event never
 * arrives — measured on the test box: run `958bf9a7`, whose report file sits on disk while the
 * ledger holds no judgement of it — the run stays terminal and unjudged for good, and the boot
 * sweep cannot help either: `reconcileUnjudgedRuns` skips any run whose `runExit` is null.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LedgerStore } from '../ledger/store'
import { makeStore, NOW } from './runner.test-support'
import {
  WATCHDOG_REASK_CAUSE,
  reaskAfterWatchdogKill,
  setWatchdogReaskSubmit,
  watchdogReaskTrigger
} from './watchdog-reask'

/** A running run with the shape a stop needs: a project, a task, a recorded pty. */
function seedRunning(store: LedgerStore, runId: string): void {
  store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
  store.createTask({
    id: 't1',
    projectId: 'p1',
    goal: 'g',
    acceptance: 'a',
    attemptCount: 1
  })
  store.startRun({
    id: runId,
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

/** The exit-shaped record the live path writes: the one that means " somebody already asked". */
function recordHostExit(store: LedgerStore, runId: string): void {
  store.finishRun(runId, 'failed', NOW, {
    kind: 'failed',
    payload: JSON.stringify({
      source: 'pty-exit',
      ptyId: 'pty-1',
      code: 0,
      cause: { kind: 'operator_close' }
    }),
    at: NOW
  })
}

afterEach(() => {
  setWatchdogReaskSubmit(null)
  vi.restoreAllMocks()
})

describe('watchdogReaskTrigger', () => {
  it('names the run, its session and the kill, which is the whole question', () => {
    expect(watchdogReaskTrigger({ id: 'r1', ptyId: 'pty-1', projectId: 'p1' })).toEqual({
      kind: 'run-ended',
      id: `run:r1:pty-1:${WATCHDOG_REASK_CAUSE}`,
      projectId: 'p1',
      runId: 'r1',
      cause: WATCHDOG_REASK_CAUSE,
      exitCode: null
    })
  })

  it('asks the same question every time, so the claim table answers instead of a second judge', () => {
    const first = watchdogReaskTrigger({ id: 'r1', ptyId: 'pty-1', projectId: 'p1' })
    const second = watchdogReaskTrigger({ id: 'r1', ptyId: 'pty-1', projectId: 'p1' })
    expect(second.id).toBe(first.id)
  })
})

describe('reaskAfterWatchdogKill', () => {
  it('re-asks for a run the host never reported an exit for', () => {
    const store = makeStore()
    seedRunning(store, 'r1')
    const run = store.listRuns()[0]
    const submit = vi.fn(() => Promise.resolve('queued'))
    setWatchdogReaskSubmit(submit)

    reaskAfterWatchdogKill(store, run)

    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit.mock.calls[0][0]).toMatchObject({
      kind: 'run-ended',
      runId: 'r1',
      cause: WATCHDOG_REASK_CAUSE
    })
    store.close()
  })

  it('leaves a run whose exit the host did report to the live path', () => {
    const store = makeStore()
    seedRunning(store, 'r1')
    recordHostExit(store, 'r1')
    const run = store.getRun('r1')
    const submit = vi.fn(() => Promise.resolve('queued'))
    setWatchdogReaskSubmit(submit)

    // Mutation: drop the `runExit` gate and an already-judged run is claimed and judged twice.
    reaskAfterWatchdogKill(store, run)

    expect(submit).not.toHaveBeenCalled()
    store.close()
  })

  it('says so when no router is installed, rather than pretending the run was asked about', () => {
    const store = makeStore()
    seedRunning(store, 'r1')
    const run = store.listRuns()[0]
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(() => reaskAfterWatchdogKill(store, run)).not.toThrow()
    expect(error).toHaveBeenCalledWith(expect.stringContaining('r1'))
    store.close()
  })

  it('reports a refused submission instead of losing it', async () => {
    const store = makeStore()
    seedRunning(store, 'r1')
    const run = store.listRuns()[0]
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    setWatchdogReaskSubmit(() => Promise.reject(new Error('router disposed')))

    reaskAfterWatchdogKill(store, run)
    await Promise.resolve()
    await Promise.resolve()

    expect(error).toHaveBeenCalledWith(expect.stringContaining('r1'), expect.any(Error))
    store.close()
  })
})

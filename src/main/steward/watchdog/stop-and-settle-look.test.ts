/**
 * The look's own stop path (M5 §4.5): the awake cap ends a look through the one settlement every
 * watchdog uses, with a reason of its own — the exit observer must read the kill back as the look's
 * timeout, not as a silence — and a note card instead of an interrupted one, or no card at all when
 * the caller says so.
 */
import { describe, expect, it } from 'vitest'
import type { LedgerStore } from '../ledger/store'
import { makeStore, NOW } from '../router/runner.test-support'
import { watchdogOf } from './watchdog-facts'
import type { StopAdmission } from './stop-and-settle'
import { stopAndSettle } from './stop-and-settle'
import { watchdogCardKey } from './watchdog-scan'

/** A host that proved the process died: the only answer that lets a run be settled `failed`. */
const killed = (): Promise<StopAdmission> => Promise.resolve({ stopped: true, ptyKilled: true })

/** A running run on a fresh project; `look` writes the task row with the look's source. */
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

describe('the look-timeout stop (M5 §4.5)', () => {
  it("writes the caller's note card and a record the facts read back as look-timeout", async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]

    const outcome = await stopAndSettle({
      store,
      run,
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      cardKey: watchdogCardKey,
      card: {
        kind: 'note',
        dedupeKey: 'look-timeout:r1',
        payload: JSON.stringify({
          reason: 'look-timeout',
          detail: 'the look used its awake window'
        }),
        taskId: 't1'
      },
      stop: killed
    })

    expect(outcome.kind).toBe('settled-failed')
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['note'])
    // Mutation: fall back to `silent` for an unrecognised reason → the exit settles `failed` but the
    // facts claim the stall watchdog did it, and the look pass counts the wrong ending.
    expect(watchdogOf(store, 'r1')).toBe('look-timeout')
  })

  it('writes no card at all when the caller says null, and still records the termination', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]

    const outcome = await stopAndSettle({
      store,
      run,
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      cardKey: watchdogCardKey,
      card: null,
      stop: killed
    })

    expect(outcome.kind).toBe('settled-failed')
    expect(store.listProjectEvents('p1')).toEqual([])
    expect(store.listEvents('r1').map((event) => event.kind)).toContain('watchdog-terminated')
    expect(watchdogOf(store, 'r1')).toBe('look-timeout')
  })

  it('keeps the default interrupted card for a run stopped without an override', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1' })
    const run = store.listRuns()[0]

    const outcome = await stopAndSettle({
      store,
      run,
      at: NOW,
      reason: 'silent',
      detail: 'the run went quiet',
      cardKey: watchdogCardKey,
      stop: killed
    })

    expect(outcome.kind).toBe('settled-failed')
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['interrupted'])
    expect(watchdogOf(store, 'r1')).toBe('silent')
  })
})

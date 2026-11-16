/**
 * The terminal-state compare-and-swap (M4 C-M4-22): one run is settled once.
 *
 * The writer and the exit observer both move runs to a terminal state, and they race by design — the
 * watchdog stops a process and the PTY exit lands while the watchdog is still writing. Without the
 * CAS both write a state, the second wins, and the run's history says two different things about how
 * it ended. Each case below is one way that race could go wrong.
 */
import { describe, expect, it } from 'vitest'
import { makeStore, NOW, seedRunningRun } from '../router/runner.test-support'

describe('finishRun CAS', () => {
  it('settles a run once: a second finish keeps the first state and writes only the event', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    const first = store.finishRun('r1', 'finished', NOW, {
      kind: 'finished',
      payload: '{}',
      at: NOW
    })
    const second = store.finishRun('r1', 'failed', NOW + 1, {
      kind: 'failed',
      payload: '{}',
      at: NOW + 1
    })
    // Mutation: drop `AND state IN (…)` from the UPDATE → the second call returns `{settled: true}`,
    // the run becomes `failed`, and both end events exist.
    expect(first).toEqual({ settled: true })
    expect(second).toEqual({ settled: false, reason: 'already-settled' })
    expect(store.getRun('r1')?.state).toBe('finished')
    expect(store.listEvents('r1').filter((e) => e.kind === 'failed')).toHaveLength(1)
  })

  it('still throws for a run the ledger does not hold', () => {
    const store = makeStore()
    // Mutation: return `not-found` here instead of throwing → a caller's typo in a run id is silent.
    expect(() => store.finishRun('nope', 'failed')).toThrow('steward ledger has no run nope')
  })

  it('stamps the run on the ledger cursor, so a remote reader sees the ending', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    const stamped = (): number => {
      const db = (
        store as unknown as { db: { prepare(sql: string): { get(id: string): unknown } } }
      ).db
      return Number(
        (
          db.prepare('SELECT updatedAt FROM steward_runs WHERE id = ?').get('r1') as {
            updatedAt: number
          }
        ).updatedAt
      )
    }
    const before = stamped()
    store.finishRun('r1', 'finished', NOW)
    // Mutation: stop stamping `updatedAt` in the terminal write → the run keeps the stamp it was
    // created with and a remote reader never sees its ending.
    expect(stamped()).toBeGreaterThan(before)
  })
})

describe('terminateRunForWatchdog', () => {
  it('writes the state, the event and the card in one transaction', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    const { result, cardId } = store.terminateRunForWatchdog({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW,
      reason: 'silent',
      detail: 'no event for two hours',
      card: {
        kind: 'interrupted',
        taskId: 't1',
        dedupeKey: 'watchdog:silent:r1',
        payload: '{}'
      }
    })
    // Mutation: write the card outside the transaction, or after the state → a crash between them
    // leaves a killed run with no card.
    expect(result).toEqual({ settled: true })
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listEvents('r1').at(-1)).toMatchObject({ kind: 'watchdog-terminated' })
    expect(store.getProjectEvent(cardId ?? 0)).toMatchObject({ kind: 'interrupted', runId: 'r1' })
  })

  it('answers already-settled for a run the exit observer closed first, and still writes the card', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    store.finishRun('r1', 'finished', NOW)
    const { result, cardId } = store.terminateRunForWatchdog({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW + 1,
      reason: 'silent',
      detail: 'lost the race',
      card: { kind: 'interrupted', taskId: 't1', dedupeKey: 'watchdog:silent:r1', payload: '{}' }
    })
    // Mutation: skip the card when the CAS loses → the person never learns the watchdog tried.
    expect(result).toEqual({ settled: false, reason: 'already-settled' })
    expect(store.getRun('r1')?.state).toBe('finished')
    expect(store.getProjectEvent(cardId ?? 0)).toMatchObject({ kind: 'interrupted' })
  })
})

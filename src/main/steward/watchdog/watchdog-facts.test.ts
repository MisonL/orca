/**
 * What the ledger says about who ended a run (M4 C-M4-22). The exit of a killed process looks like a
 * clean one — exit code 0 on some hosts — so the only reliable answer is the record the watchdog wrote
 * before it did the killing.
 */
import { describe, expect, it } from 'vitest'
import { makeStore, NOW, seedRunningRun } from '../router/runner.test-support'
import { reasonOfWatchdogPayload, settledStateFor, watchdogOf } from './watchdog-facts'

describe('watchdogOf', () => {
  it('finds the reason the watchdog recorded, and null when none did', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    expect(watchdogOf(store, 'r1')).toBeNull()
    store.appendEvent({
      runId: 'r1',
      kind: 'watchdog-terminated',
      payload: JSON.stringify({ reason: 'no-progress' }),
      at: NOW
    })
    // Mutation: read only the newest event (`listEvents(id, 1)`) → the exit event the observer writes
    // afterwards hides the kill, and the run settles as whatever the exit code says.
    store.appendEvent({ runId: 'r1', kind: 'failed', payload: '{}', at: NOW + 1 })
    expect(watchdogOf(store, 'r1')).toBe('no-progress')
  })

  it('reads an unparseable payload as the silent watchdog, never as "no kill"', () => {
    // Mutation: return null for a payload that does not parse → a corrupted record turns a kill back
    // into a clean exit.
    expect(reasonOfWatchdogPayload('not json')).toBe('silent')
    expect(reasonOfWatchdogPayload(JSON.stringify({ reason: 'something-else' }))).toBe('silent')
  })
})

describe('settledStateFor', () => {
  it('settles a killed run as failed whatever the exit code claims', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    store.appendEvent({
      runId: 'r1',
      kind: 'watchdog-terminated',
      payload: JSON.stringify({ reason: 'silent' }),
      at: NOW
    })
    // Mutation: return `stateFromExit` unconditionally → a watchdog's SIGTERM reads as a clean finish.
    expect(settledStateFor(store, { id: 'r1' }, 'finished')).toBe('failed')
  })

  it('leaves an ordinary run to its exit code', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    expect(settledStateFor(store, { id: 'r1' }, 'finished')).toBe('finished')
    expect(settledStateFor(store, { id: 'r1' }, 'failed')).toBe('failed')
  })
})

describe('the look-timeout reason (M5 §4.5)', () => {
  it('reads a look-timeout record as itself, and anything unknown as the silent watchdog', () => {
    // Mutation: drop 'look-timeout' from the recognised set → the look pass reads its own kill as a
    // silence and counts the wrong ending.
    expect(reasonOfWatchdogPayload(JSON.stringify({ reason: 'look-timeout' }))).toBe('look-timeout')
    expect(reasonOfWatchdogPayload(JSON.stringify({ reason: 'something-else' }))).toBe('silent')
  })
})

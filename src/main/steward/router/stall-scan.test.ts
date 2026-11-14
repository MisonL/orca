import { describe, expect, it } from 'vitest'
import { STALL_MINUTES } from './rules'
import { makeStore, NOW, seedRunningRun } from './runner.test-support'
import { startStallScan } from './stall-scan'

describe('stall scan', () => {
  it('writes one stalled event per task, and never a second for the same one', () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - (STALL_MINUTES + 1) * 60_000
    })
    expect(startStallScan({ store, now: NOW })).toBe(1)
    expect(startStallScan({ store, now: NOW })).toBe(0)
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'stalled')).toHaveLength(
      1
    )
  })

  it('keeps one stalled card after it was answered, so the scan never asks twice', () => {
    // This exercises the scan's own dedupe key, not `writeCard`: the scan appends its card directly,
    // so a failure card's reopened-key family must not reach it. (The kind guard in `writeCard` has
    // its own case in `runner-cards.test.ts`.)
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - (STALL_MINUTES + 1) * 60_000
    })
    expect(startStallScan({ store, now: NOW })).toBe(1)
    const card = store.listProjectEvents('p1').find((event) => event.kind === 'stalled')
    store.setProjectEventHandled(card?.id ?? 0, true)

    expect(startStallScan({ store, now: NOW + 60_000 })).toBe(0)
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'stalled')).toHaveLength(
      1
    )
  })

  it('does not call a run stalled while it still has time', () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - (STALL_MINUTES - 1) * 60_000
    })
    expect(startStallScan({ store, now: NOW })).toBe(0)
  })

  it('calls a run silent for exactly the stall window stalled, and says so honestly', () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - STALL_MINUTES * 60_000
    })
    expect(startStallScan({ store, now: NOW })).toBe(1)
    const card = store.listProjectEvents('p1').find((event) => event.kind === 'stalled')
    // The card time comes from the injected clock, not the wall clock: a replayed scan writes the
    // same row, and the detail never contradicts the boundary it crossed.
    expect(card).toMatchObject({ at: NOW, runId: 'r1', taskId: 't1' })
    expect(JSON.parse(card?.payload ?? '{}')).toMatchObject({
      detail: `No event for ${String(STALL_MINUTES)} minutes.`
    })
  })

  it('does not stall a task whose worker reported, however long it idles afterwards', () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - (STALL_MINUTES + 30) * 60_000
    })
    // The report is the last thing that happened, and it is old: without the exclusion this run is
    // exactly what the silence rule would ask about. The report is what the router judges when the
    // run ends, so a quiet agent after it is not a stall.
    store.appendEvent({
      runId: 'r1',
      kind: 'report',
      payload: '{}',
      at: NOW - (STALL_MINUTES + 10) * 60_000
    })

    expect(startStallScan({ store, now: NOW })).toBe(0)
  })

  it('never stalls a run that has already ended', () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - (STALL_MINUTES + 1) * 60_000
    })
    // Ended before any scan saw it: the run is not waiting on anything, so the silence is history.
    store.finishRun('r1', 'finished', NOW)

    expect(startStallScan({ store, now: NOW })).toBe(0)
  })
})

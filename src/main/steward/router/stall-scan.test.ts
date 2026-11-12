import { describe, expect, it } from 'vitest'
import { STALL_MINUTES } from './rules'
import { makeStore, NOW, seedRunningRun } from './runner.test-support'
import { startStallScan } from './stall-scan'

describe('stall scan', () => {
  it('writes one stalled event per task and stays silent once the run is not open', () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - (STALL_MINUTES + 1) * 60_000
    })
    expect(startStallScan({ store, now: NOW })).toBe(1)
    expect(startStallScan({ store, now: NOW })).toBe(0)
    store.finishRun('r1', 'finished', NOW)
    expect(startStallScan({ store, now: NOW })).toBe(0)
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
})

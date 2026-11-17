/**
 * Run costs (M4 §9): one row per run, the reading that produced it recorded beside the number, and
 * a day's total that says how many runs it could not price.
 */
import { describe, expect, it } from 'vitest'
import { makeStore } from './store-router-fixtures.test-support'

describe('recordRunCost', () => {
  it('records once per run and keeps the first reading', () => {
    const s = makeStore()
    const first = s.recordRunCost({
      runId: 'r1',
      provider: 'claude',
      inputTokens: 100,
      outputTokens: 50,
      estimatedUsd: 0.4,
      source: 'session',
      at: 1000
    })
    // Mutation: INSERT without ON CONFLICT → the run's second reading (at end) throws instead of
    // being a harmless repeat, and the run's ending fails on a bookkeeping step.
    const again = s.recordRunCost({
      runId: 'r1',
      provider: 'claude',
      inputTokens: 999,
      outputTokens: 999,
      estimatedUsd: 9,
      source: 'session',
      at: 2000
    })
    expect(first).toBe(true)
    expect(again).toBe(false)
    expect(s.getRunCost('r1')).toMatchObject({ inputTokens: 100, estimatedUsd: 0.4, at: 1000 })
  })

  it('keeps a run-count row with no dollar figure as null, never zero', () => {
    const s = makeStore()
    s.recordRunCost({
      runId: 'r1',
      provider: 'claude',
      inputTokens: 0,
      outputTokens: 0,
      estimatedUsd: null,
      source: 'run-count',
      at: 1000
    })
    // Mutation: store null as 0 → the day's total claims a known $0 spend for a run nobody could
    // price, and the budget reads "we spent nothing" from an unknown.
    expect(s.getRunCost('r1')?.estimatedUsd).toBeNull()
  })
})

describe('daySpend', () => {
  it('adds the priced runs and counts the ones it could not price', () => {
    const s = makeStore()
    s.recordRunCost({
      runId: 'a',
      provider: 'claude',
      inputTokens: 1,
      outputTokens: 1,
      estimatedUsd: 1.5,
      source: 'session',
      at: 1
    })
    s.recordRunCost({
      runId: 'b',
      provider: 'claude',
      inputTokens: 1,
      outputTokens: 1,
      estimatedUsd: 2.5,
      source: 'tokens',
      at: 1
    })
    s.recordRunCost({
      runId: 'c',
      provider: 'claude',
      inputTokens: 0,
      outputTokens: 0,
      estimatedUsd: null,
      source: 'run-count',
      at: 1
    })
    // Mutation: divide or average by priced runs only → three runs with $4 quoted look like $2 each
    // somewhere downstream, and the uncosted run vanishes from the total.
    expect(s.daySpend(['a', 'b', 'c'])).toEqual({ runs: 3, usd: 4, uncosted: 1 })
  })

  it('counts a run with no cost row at all as uncosted', () => {
    const s = makeStore()
    expect(s.daySpend(['missing'])).toEqual({ runs: 1, usd: 0, uncosted: 1 })
  })
})

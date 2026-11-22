/**
 * The figure a reservation settles at (M4 §9), and the endings that count as a spent attempt.
 */
import { describe, expect, it } from 'vitest'
import { costReadingOfRow, SETTLING_OUTCOMES, settledUsdOf } from './settle-cost'

describe('costReadingOfRow', () => {
  it('normalizes a numeric text cost to the number used for settlement', () => {
    expect(costReadingOfRow({ estimatedUsd: '9', source: 'session' })).toEqual({
      estimatedUsd: 9,
      source: 'session'
    })
  })
})

describe('settledUsdOf', () => {
  it('settles at the priced reading, not at the reservation', () => {
    // Mutation: ignore the reading and settle at the reservation → every run is billed its estimate
    // and the difference between the estimate and the bill is invisible for ever.
    expect(settledUsdOf(1, { estimatedUsd: 3.25, source: 'session' })).toEqual({
      spentUsd: 3.25,
      source: 'session'
    })
  })

  it('does not clamp a reading that outran the reservation', () => {
    // Mutation: `Math.min(reserved, reading)` → a run that cost $7 against a $1 estimate is charged
    // $1, and the next claim reads a day with money that is already gone.
    expect(settledUsdOf(1, { estimatedUsd: 7, source: 'tokens' })).toEqual({
      spentUsd: 7,
      source: 'tokens'
    })
  })

  it('settles at the reservation when nothing priced the run', () => {
    // Mutation: settle an unpriced run at zero → 'we do not know' would read as costed,
    // and the day's room goes on spending nobody measured.
    expect(settledUsdOf(2.5, null)).toEqual({ spentUsd: 2.5, source: 'reservation' })
    expect(settledUsdOf(2.5, { estimatedUsd: null, source: 'run-count' })).toEqual({
      spentUsd: 2.5,
      source: 'reservation'
    })
  })

  it('refuses a "reading" that carries no usable dollar figure', () => {
    // Mutation: drop the sanity check → a NaN or negative reading overwrites the reserved amount and
    // the day's total (a SUM) stops being a number.
    expect(settledUsdOf(2, { estimatedUsd: Number.NaN, source: 'session' })).toEqual({
      spentUsd: 2,
      source: 'reservation'
    })
    expect(settledUsdOf(2, { estimatedUsd: -3, source: 'tokens' })).toEqual({
      spentUsd: 2,
      source: 'reservation'
    })
  })

  it('does not quote a dollar figure a run-count reading says it does not have', () => {
    // Mutation: trust any numeric `estimatedUsd` → a `run-count` row that happens to carry a number
    // is quoted as a priced bill under the wrong source.
    expect(settledUsdOf(2, { estimatedUsd: 9, source: 'run-count' })).toEqual({
      spentUsd: 2,
      source: 'reservation'
    })
  })
})

describe('SETTLING_OUTCOMES', () => {
  it('settles every conclusion the outcome table can write', () => {
    // The five outcomes `OUTCOME_SUCCESSORS` names; a sixth added there without adding it here would
    // leave its reservation open for ever.
    for (const outcome of ['evidence-passed', 'rejected', 'accepted', 'not-verified', 'failed']) {
      expect(SETTLING_OUTCOMES.has(outcome)).toBe(true)
    }
  })

  it('is not a run-state list', () => {
    // Mutation: add `needs-human` (a run state, never an outcome) → the sweep's own call would settle
    // an attempt that is still owed a person's answer.
    expect(SETTLING_OUTCOMES.has('needs-human')).toBe(false)
    expect(SETTLING_OUTCOMES.has('running')).toBe(false)
  })
})

/**
 * The dollar gate (M4 §9): run counts are a hard gate under every basis, dollars only where the
 * basis produced them, and the basis is always named.
 */
import { describe, expect, it } from 'vitest'
import { budgetAnswer, budgetBasisFor, type SpendFacts } from './dollar-gate'

const facts: SpendFacts = {
  projectRuns: 3,
  globalRuns: 10,
  projectUsd: 2,
  globalUsd: 20,
  uncostedRuns: 0
}

const caps = { projectRuns: 20, globalRuns: 200, projectUsd: 5, globalUsd: 60 }

describe('budgetAnswer', () => {
  it('opens while both the counts and the dollars have room', () => {
    expect(budgetAnswer(facts, caps, 'session')).toEqual({
      open: true,
      basis: 'session',
      remainingUsd: 3
    })
  })

  it('refuses on the run count even in a session basis', () => {
    // Mutation: check dollars only → a day of twenty free runs keeps starting more, which is the
    // unbounded-work case the run count exists to stop.
    expect(budgetAnswer({ ...facts, projectRuns: 20 }, caps, 'session')).toEqual({
      open: false,
      basis: 'session',
      refusal: { scope: 'project', spent: 20, cap: 20, unit: 'runs' }
    })
  })

  it('refuses on the global dollar cap before the project one', () => {
    expect(budgetAnswer({ ...facts, globalUsd: 60 }, caps, 'session')).toEqual({
      open: false,
      basis: 'session',
      refusal: { scope: 'global', spent: 60, cap: 60, unit: 'usd' }
    })
  })

  it('refuses on the project dollar cap', () => {
    expect(budgetAnswer({ ...facts, projectUsd: 5 }, caps, 'session')).toMatchObject({
      open: false,
      refusal: { scope: 'project', unit: 'usd' }
    })
  })

  it('a run-count basis ignores dollars and says so', () => {
    // Mutation: apply dollar caps on a run-count basis → a build with no cost data refuses every
    // start after the first run that happened to have a stale cost row.
    expect(budgetAnswer({ ...facts, projectUsd: 999 }, caps, 'run-count')).toEqual({
      open: true,
      basis: 'run-count',
      remainingUsd: null
    })
  })

  it('a null cap means only the run count gates', () => {
    expect(
      budgetAnswer(
        { ...facts, projectUsd: 999, globalUsd: 999 },
        { ...caps, projectUsd: null, globalUsd: null },
        'session'
      )
    ).toEqual({ open: true, basis: 'session', remainingUsd: null })
  })

  it('compares a dollar total that is a floor as a floor', () => {
    // Two of five runs could not be priced: $4.9 is what is known, and the gate answers on that
    // number alone — an uncosted run is not a discount, so nothing pads the total down.
    const answer = budgetAnswer({ ...facts, projectUsd: 4.9, uncostedRuns: 2 }, caps, 'session')
    expect(answer.open).toBe(true)
    expect(answer.open && answer.remainingUsd).toBeCloseTo(0.1, 6)
    // Mutation: subtract the uncosted runs (e.g. `projectUsd - uncostedRuns * something`) or require
    // zero uncosted runs before opening → the answer stays open only by luck, or turns into a
    // refusal nobody can act on.
    const priced = budgetAnswer({ ...facts, projectUsd: 4.9 }, caps, 'session')
    expect(answer).toEqual(priced)
  })
})

describe('budgetBasisFor', () => {
  it('names the fallback the headless shape runs on', () => {
    // Mutation: always claim `session` → orcad quotes dollars it never read, and the card says
    // "spent $0" for a day of real work.
    expect(budgetBasisFor(true)).toBe('session')
    expect(budgetBasisFor(false)).toBe('run-count')
  })
})

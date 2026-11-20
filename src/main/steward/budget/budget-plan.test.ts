/**
 * The settings block as the claim one dispatch makes (M4 §9). Every acceptance names the mutation
 * that turns it red.
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ESTIMATED_USD_PER_ATTEMPT,
  DEFAULT_GLOBAL_USD_CAP_PER_DAY,
  DEFAULT_PROJECT_USD_CAP_PER_DAY,
  budgetPlanOf,
  localDayKey
} from './budget-plan'

/** Noon on 2026-11-20 in the operator's own zone. */
const NOON = new Date(2026, 10, 20, 12, 0, 0).getTime()

describe('budgetPlanOf', () => {
  it('has no plan when the profile never mentions a budget', () => {
    // Mutation: treat `undefined` as "the defaults" → every existing profile starts refusing
    // dispatches at $5 a day, work nobody asked to cap.
    expect(budgetPlanOf(undefined, NOON)).toBeNull()
    expect(budgetPlanOf(null, NOON)).toBeNull()
  })

  it('has no plan when the block is present but does not enable itself', () => {
    // Mutation: gate on the block's presence rather than `enabled === true` → an empty or disabled
    // block saved for a later edit starts refusing work the moment it lands.
    expect(budgetPlanOf({}, NOON)).toBeNull()
    expect(budgetPlanOf({ enabled: false }, NOON)).toBeNull()
  })

  it('answers the design’s figures for an enabled block that names none', () => {
    expect(budgetPlanOf({ enabled: true }, NOON)).toEqual({
      dayKey: '2026-11-20',
      estimatedUsd: DEFAULT_ESTIMATED_USD_PER_ATTEMPT,
      projectUsdCap: DEFAULT_PROJECT_USD_CAP_PER_DAY,
      globalUsdCap: DEFAULT_GLOBAL_USD_CAP_PER_DAY
    })
    // The design's numbers, written out: a default that drifts silently is a cap nobody chose.
    expect([
      DEFAULT_ESTIMATED_USD_PER_ATTEMPT,
      DEFAULT_PROJECT_USD_CAP_PER_DAY,
      DEFAULT_GLOBAL_USD_CAP_PER_DAY
    ]).toEqual([1, 5, 60])
  })

  it('keeps what the block names, including a zero', () => {
    // Mutation: `value || fallback` → an explicit 0 (a block that charges no estimate) becomes $1.
    expect(
      budgetPlanOf(
        {
          enabled: true,
          estimatedUsdPerAttempt: 0,
          projectUsdCapPerDay: 2.5,
          globalUsdCapPerDay: 40
        },
        NOON
      )
    ).toMatchObject({ estimatedUsd: 0, projectUsdCap: 2.5, globalUsdCap: 40 })
  })

  it('takes a null cap as "no check", not as the default', () => {
    // Mutation: route null through the default → a deliberately uncapped project is refused at $5,
    // and the card names a cap the person never set.
    expect(
      budgetPlanOf({ enabled: true, projectUsdCapPerDay: null, globalUsdCapPerDay: null }, NOON)
    ).toMatchObject({ projectUsdCap: null, globalUsdCap: null })
  })

  it('answers the defaults for values it cannot use', () => {
    // Mutation: pass NaN or a negative through → the cap arithmetic silently stops refusing (every
    // comparison against NaN is false), which is the dangerous direction for a money gate.
    expect(
      budgetPlanOf(
        {
          enabled: true,
          estimatedUsdPerAttempt: Number.NaN,
          projectUsdCapPerDay: -1,
          globalUsdCapPerDay: Number.POSITIVE_INFINITY
        },
        NOON
      )
    ).toMatchObject({ estimatedUsd: 1, projectUsdCap: 5, globalUsdCap: 60 })
  })
})

describe('localDayKey', () => {
  it('names the local day, padded, for both sides of midnight', () => {
    expect(localDayKey(new Date(2026, 0, 5, 0, 0, 0).getTime())).toBe('2026-01-05')
    expect(localDayKey(new Date(2026, 0, 5, 23, 59, 59).getTime())).toBe('2026-01-05')
    expect(localDayKey(new Date(2026, 0, 6, 0, 0, 1).getTime())).toBe('2026-01-06')
  })

  it('is the operator’s day, not UTC’s', () => {
    // 00:30 local on a UTC+8 machine is still the previous day in UTC. Mutation: `toISOString()`
    // → the early-morning attempt is booked against yesterday's cap and today's stays open.
    const justAfterMidnight = new Date(2026, 10, 21, 0, 30, 0).getTime()
    expect(new Date(justAfterMidnight).getDate()).toBe(21)
    expect(localDayKey(justAfterMidnight)).toBe('2026-11-21')
  })
})

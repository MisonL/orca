import { describe, expect, it } from 'vitest'
import { lookDueOf, lookOriginKeyOf } from './look-schedule'

const TODAY = new Date(2026, 11, 9, 12).getTime()
const YESTERDAY = new Date(2026, 11, 8, 23, 59).getTime()

const due = (over: Partial<Parameters<typeof lookDueOf>[0]> = {}): boolean =>
  lookDueOf({
    now: TODAY,
    enabled: true,
    paused: false,
    pausedAt: null,
    lastLookAt: null,
    inFlight: false,
    ...over
  })

describe('daily look slots', () => {
  it('opens one local day slot across midnight, not 24 hours after the last run', () => {
    expect(due({ lastLookAt: YESTERDAY })).toBe(true)
    expect(due({ lastLookAt: new Date(2026, 11, 9).getTime() })).toBe(false)
    expect(lookOriginKeyOf('p1', TODAY)).toBe('look:p1:2026-12-09')
  })

  it('uses only the current day after sleeping through several days', () => {
    expect(due({ lastLookAt: new Date(2026, 11, 1).getTime() })).toBe(true)
    expect(due({ lastLookAt: TODAY })).toBe(false)
  })

  it('leaves the slot available after either pause is cleared', () => {
    expect(due({ paused: true, lastLookAt: YESTERDAY })).toBe(false)
    expect(due({ pausedAt: YESTERDAY })).toBe(false)
    expect(due({ enabled: false })).toBe(false)
    expect(due({ lastLookAt: YESTERDAY })).toBe(true)
  })

  it('never overlaps an in-flight look, even on the next day', () => {
    expect(due({ inFlight: true, lastLookAt: YESTERDAY })).toBe(false)
  })
})

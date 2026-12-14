import { describe, expect, it } from 'vitest'
import { lookDueOf, lookOriginKeyOf, lookSlotStartOf } from './look-schedule'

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

describe('six-hour slots', () => {
  const at = (hour: number, minute = 0): number => new Date(2026, 11, 9, hour, minute).getTime()

  it('opens a new slot at each local six-hour boundary', () => {
    expect(lookSlotStartOf(at(5, 59), 'hourly6')).toBe(at(0))
    expect(lookSlotStartOf(at(6), 'hourly6')).toBe(at(6))
    expect(lookSlotStartOf(at(11, 59), 'hourly6')).toBe(at(6))
    expect(lookSlotStartOf(at(18), 'hourly6')).toBe(at(18))
    expect(lookSlotStartOf(at(23, 59), 'hourly6')).toBe(at(18))
  })

  it('becomes due again when the next window opens, and not before', () => {
    expect(due({ cadence: 'hourly6', now: at(11, 59), lastLookAt: at(6, 30) })).toBe(false)
    expect(due({ cadence: 'hourly6', now: at(12), lastLookAt: at(6, 30) })).toBe(true)
  })

  it('keys each window apart, while a daily slot keeps its bare day key', () => {
    expect(lookOriginKeyOf('p1', at(7), 'hourly6')).toBe('look:p1:2026-12-09-06')
    expect(lookOriginKeyOf('p1', at(23), 'hourly6')).toBe('look:p1:2026-12-09-18')
    expect(lookOriginKeyOf('p1', at(23))).toBe('look:p1:2026-12-09')
  })

  it('still spends only the current window after sleeping through several', () => {
    expect(due({ cadence: 'hourly6', now: at(14), lastLookAt: at(2) })).toBe(true)
    expect(due({ cadence: 'hourly6', now: at(14), lastLookAt: at(12, 30) })).toBe(false)
  })

  it('keeps the pauses and the in-flight guard ahead of the window check', () => {
    expect(due({ cadence: 'hourly6', now: at(12), lastLookAt: at(6), pausedAt: at(7) })).toBe(false)
    expect(due({ cadence: 'hourly6', now: at(12), lastLookAt: at(6), inFlight: true })).toBe(false)
  })
})

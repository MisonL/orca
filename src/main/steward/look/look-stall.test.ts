import { describe, expect, it } from 'vitest'
import { LOOK_AWAKE_CAP_MINUTES, lookAwakeCapMinutesOf } from './look-stall'

/**
 * The look's awake cap is a leash, not a constant of nature: a host whose model answers slowly (a
 * relayed provider, a long system prompt) legitimately needs more than the default ten minutes, while
 * a profile that writes nonsense must fall back to the default instead of disarming the leash.
 */
describe('lookAwakeCapMinutesOf', () => {
  it('answers the default when the profile says nothing', () => {
    expect(LOOK_AWAKE_CAP_MINUTES).toBe(10)
    expect(lookAwakeCapMinutesOf(undefined)).toBe(10)
    expect(lookAwakeCapMinutesOf({})).toBe(10)
  })

  it('keeps every sane choice, rounded', () => {
    expect(lookAwakeCapMinutesOf({ awakeCapMinutes: 30 })).toBe(30)
    expect(lookAwakeCapMinutesOf({ awakeCapMinutes: 7 })).toBe(7)
    expect(lookAwakeCapMinutesOf({ awakeCapMinutes: 20.4 })).toBe(20)
  })

  it('clamps into the 5–60 window, and reads nonsense as the default', () => {
    expect(lookAwakeCapMinutesOf({ awakeCapMinutes: 1 })).toBe(5)
    expect(lookAwakeCapMinutesOf({ awakeCapMinutes: 0 })).toBe(5)
    expect(lookAwakeCapMinutesOf({ awakeCapMinutes: 999 })).toBe(60)
    expect(lookAwakeCapMinutesOf({ awakeCapMinutes: Number.NaN })).toBe(10)
    expect(lookAwakeCapMinutesOf({ awakeCapMinutes: Number.POSITIVE_INFINITY })).toBe(10)
  })
})

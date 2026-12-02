import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  noteStewardGithubPollStart,
  prRefreshPacing,
  stewardGithubBudgetDelayMs
} from './pr-refresh-pacing-instance'

afterEach(() => {
  vi.useRealTimers()
})

describe('the steward GitHub poll’s entry into the PR refresh budget', () => {
  it('makes the poll wait the minimum background spacing after a poll start', () => {
    vi.useFakeTimers()
    // The module-level instance may already have starts from other cases in this file; draining the
    // window is not something a test can do, so the assertions are relative to the last start.
    noteStewardGithubPollStart()

    const delay = stewardGithubBudgetDelayMs()

    expect(delay).toBeGreaterThan(0)
    expect(delay).toBeLessThanOrEqual(10_000)
  })

  it('lets the poll start again once the spacing has passed', () => {
    vi.useFakeTimers()
    noteStewardGithubPollStart()
    expect(stewardGithubBudgetDelayMs()).toBeGreaterThan(0)

    vi.advanceTimersByTime(10_000)

    // The shared instance is what the coordinator's drainer also reads; this only proves the bridge
    // reports the same clock rather than a private one.
    expect(prRefreshPacing.nextBudgetDelay()).toBe(0)
    expect(stewardGithubBudgetDelayMs()).toBe(0)
  })
})

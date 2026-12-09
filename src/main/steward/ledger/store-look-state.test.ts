/**
 * The look state (M5 §4.6, D-M5-7): one row per project, one classification per run, and a streak
 * that pauses the look at ten consecutive failures. The latch is what makes the classifier idempotent
 * — the same run classified twice counts once — and the pause is cleared only by a person.
 */
import { describe, expect, it } from 'vitest'
import { makeStore } from './store-router-fixtures.test-support'

const classify = (
  s: ReturnType<typeof makeStore>,
  runId: string,
  now: number,
  failure = true
): ReturnType<ReturnType<typeof makeStore>['recordLookClassification']> =>
  s.recordLookClassification({ projectId: 'p1', runId, now, failure })

describe('recordLookClassification', () => {
  it('counts one failure per run, latches the run, and pauses on the tenth', () => {
    const s = makeStore()
    expect(s.getLookState('p1')).toBeNull()

    expect(classify(s, 'r1', 1000)).toEqual({ outcome: 'counted', streak: 1, paused: false })
    // Mutation: re-count a run the latch already names → a retried sweep doubles the streak.
    expect(classify(s, 'r1', 1001)).toEqual({ outcome: 'already', streak: 1, paused: false })

    for (let index = 2; index <= 9; index += 1) {
      expect(classify(s, `r${String(index)}`, 1000 + index)).toEqual({
        outcome: 'counted',
        streak: index,
        paused: false
      })
    }
    expect(classify(s, 'r10', 1100)).toEqual({ outcome: 'counted', streak: 10, paused: true })
    expect(s.getLookState('p1')).toMatchObject({
      failureStreak: 10,
      pausedAt: 1100,
      pausedReason: 'consecutive-failures',
      lastClassifiedRunId: 'r10'
    })
    // A run classified after the pause keeps it paused; the person's re-open is the only way out.
    expect(classify(s, 'r11', 1200)).toEqual({ outcome: 'counted', streak: 11, paused: true })
  })

  it('clears the streak on a passing run, and the latch still holds once per run', () => {
    const s = makeStore()
    classify(s, 'r1', 1000)
    classify(s, 'r2', 1100)
    expect(classify(s, 'r3', 1200, false)).toEqual({ outcome: 'cleared', streak: 0, paused: false })
    // Mutation: drop the latch on the clearing path → the same success re-cleared is a no-op here,
    // but a settled-then-replayed trigger must not count as a fresh classification either.
    expect(classify(s, 'r3', 1300, false)).toEqual({ outcome: 'already', streak: 0, paused: false })
  })

  it('never unpauses by itself: a passing run after the pause stays paused', () => {
    const s = makeStore()
    for (let index = 1; index <= 10; index += 1) {
      classify(s, `r${String(index)}`, 1000 + index)
    }
    expect(classify(s, 'r11', 1200, false)).toEqual({ outcome: 'cleared', streak: 0, paused: true })
    expect(s.getLookState('p1')?.pausedAt).not.toBeNull()
  })
})

describe('noteLookRun and clearLookPause', () => {
  it('keeps the newest look time, not the latest write', () => {
    const s = makeStore()
    s.noteLookRun('p1', 1000)
    s.noteLookRun('p1', 900)
    expect(s.getLookState('p1')?.lastLookAt).toBe(1000)
    s.noteLookRun('p1', 2000)
    expect(s.getLookState('p1')?.lastLookAt).toBe(2000)
  })

  it('re-opens a paused look: the pause and the streak reset together', () => {
    const s = makeStore()
    for (let index = 1; index <= 10; index += 1) {
      classify(s, `r${String(index)}`, 1000 + index)
    }
    s.clearLookPause('p1', 3000)
    expect(s.getLookState('p1')).toMatchObject({
      pausedAt: null,
      pausedReason: null,
      failureStreak: 0
    })
    // The next failure after a re-open starts a fresh streak instead of re-pausing on the spot.
    expect(classify(s, 'r11', 3100)).toEqual({ outcome: 'counted', streak: 1, paused: false })
  })
})

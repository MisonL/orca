import { describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { NOW } from './runner.test-support'
import { startTick } from './tick'

describe('tick', () => {
  it('submits one tick per project per minute, and stops when the handle is closed', async () => {
    const submitted: RouterTrigger[] = []
    vi.useFakeTimers()
    try {
      const stop = startTick({
        projects: () => [{ id: 'p1' }, { id: 'p2' }] as never,
        submit: async (t) => {
          submitted.push(t)
          return { handled: true, decisionId: 1, rule: 'wait', stage: 'applied' }
        },
        now: () => NOW
      })
      vi.advanceTimersByTime(60_000)
      await vi.advanceTimersByTimeAsync(0)
      expect(submitted.map((t) => t.id)).toEqual([
        `tick:p1:${Math.floor(NOW / 60_000)}`,
        `tick:p2:${Math.floor(NOW / 60_000)}`
      ])
      stop()
      vi.advanceTimersByTime(120_000)
      await vi.advanceTimersByTimeAsync(0)
      expect(submitted).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps ticking after one submit rejects', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      startTick({
        projects: () => [{ id: 'p1' }] as never,
        submit: async () => {
          calls += 1
          throw new Error('boom')
        },
        now: () => NOW
      })
      vi.advanceTimersByTime(60_000)
      await vi.advanceTimersByTimeAsync(0)
      vi.advanceTimersByTime(60_000)
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toBe(2)
      expect(error).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

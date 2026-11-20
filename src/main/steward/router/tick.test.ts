import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { NOW } from './runner.test-support'
import { startTick } from './tick'

/** The `SubmitOutcome` a tick's submit returns; the tick only needs it to be a resolved promise. */
const applied = { handled: true, decisionId: 1, rule: 'wait', stage: 'applied' } as const

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('tick', () => {
  it('submits one tick per project per minute, and stops when the handle is closed', async () => {
    const submitted: RouterTrigger[] = []
    vi.useFakeTimers()
    const stop = startTick({
      projects: () => [{ id: 'p1' }, { id: 'p2' }] as never,
      submit: async (t) => {
        submitted.push(t)
        return applied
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
  })

  it('names the same trigger twice within one minute', async () => {
    const submitted: RouterTrigger[] = []
    vi.useFakeTimers()
    startTick({
      projects: () => [{ id: 'p1' }] as never,
      submit: async (t) => {
        submitted.push(t)
        return applied
      },
      now: () => NOW,
      // Two passes inside the same epoch minute: the ledger's unique trigger id is what keeps the
      // second one from being judged as a second question.
      intervalMs: 10_000
    })
    vi.advanceTimersByTime(10_000)
    await vi.advanceTimersByTimeAsync(0)
    vi.advanceTimersByTime(10_000)
    await vi.advanceTimersByTimeAsync(0)

    expect(submitted).toHaveLength(2)
    expect(submitted[0].id).toBe(submitted[1].id)
  })

  it('keeps ticking after one submit rejects', async () => {
    vi.useFakeTimers()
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
  })

  it('keeps the other projects in the pass when one submission throws synchronously', async () => {
    vi.useFakeTimers()
    const submitted: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    startTick({
      projects: () => [{ id: 'p1' }, { id: 'p2' }] as never,
      submit: (t) => {
        submitted.push(t.projectId)
        if (t.projectId === 'p1') {
          // A submit that throws before returning its promise: `.catch` alone would never see this.
          throw new Error('boom')
        }
        return Promise.resolve(applied)
      },
      now: () => NOW
    })

    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow()
    await vi.advanceTimersByTimeAsync(0)

    // An uncaught throw here would leave the interval callback and reach the main-process guard,
    // which turns it into an app exit.
    expect(submitted).toEqual(['p1', 'p2'])
    expect(error).toHaveBeenCalled()
  })

  it('survives a project whose id cannot even be read', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const submitted: string[] = []
    const exploding = {
      get id(): string {
        throw new Error('the project row is unreadable')
      }
    }
    startTick({
      projects: () => [exploding, { id: 'p2' }] as never,
      submit: async (t) => {
        submitted.push(t.projectId)
        return applied
      },
      now: () => NOW
    })

    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow()
    await vi.advanceTimersByTimeAsync(0)

    // Reading a field of a caller-owned object runs caller code; a throw there must not reach the
    // interval, and the projects after it must still be woken this minute.
    expect(submitted).toEqual(['p2'])
    expect(error).toHaveBeenCalled()
  })

  it('survives a project list that throws, and keeps ticking afterwards', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    let reads = 0
    const submitted: string[] = []
    startTick({
      // The ledger is closed during shutdown while the interval is still armed: this is what that
      // read does.
      projects: () => {
        reads += 1
        if (reads === 1) {
          throw new Error('the steward ledger is closed')
        }
        return [{ id: 'p1' }]
      },
      submit: async (t) => {
        submitted.push(t.projectId)
        return applied
      },
      now: () => NOW
    })

    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    vi.advanceTimersByTime(60_000)
    await vi.advanceTimersByTimeAsync(0)

    expect(submitted).toEqual(['p1'])
    expect(error).toHaveBeenCalled()
  })
})

describe('a dark wake (M4 §8.1 ruling)', () => {
  it('submits nothing until the machine has settled, then the next minute wakes the projects', async () => {
    const submitted: RouterTrigger[] = []
    vi.useFakeTimers()
    let settled = false
    let wall = NOW
    const stop = startTick({
      projects: () => [{ id: 'p1' }] as never,
      submit: async (t) => {
        submitted.push(t)
        return applied
      },
      now: () => wall,
      settled: () => settled
    })
    vi.advanceTimersByTime(60_000)
    await vi.advanceTimersByTimeAsync(0)
    // Mutation: drop the settled check → a due retry starts a run inside a dark wake that ends
    // seconds later, freezing the CLI before it reaches its first token.
    expect(submitted).toEqual([])
    settled = true
    wall += 60_000
    vi.advanceTimersByTime(60_000)
    await vi.advanceTimersByTimeAsync(0)
    expect(submitted.map((t) => t.id)).toEqual([`tick:p1:${Math.floor((NOW + 60_000) / 60_000)}`])
    stop()
  })

  it('treats a throwing clock as a failed pass, not as an app exit', () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stop = startTick({
      projects: () => [{ id: 'p1' }] as never,
      submit: async () => applied,
      now: () => NOW,
      settled: () => {
        throw new Error('the clock is gone')
      }
    })
    // An exception escaping the interval would reach the main-process guard.
    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow()
    expect(error).toHaveBeenCalledWith(
      '[steward] a tick pass could not start; the next one still runs:',
      expect.any(Error)
    )
    stop()
  })
})

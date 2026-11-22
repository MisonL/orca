/**
 * The join primitive behind §9's exit reading: it must clear every scan in flight, including ones
 * started in a wake-up window, and it must stop waiting when a flood outlasts its cap.
 */
import { describe, expect, it, vi } from 'vitest'
import { joinInFlightScans } from './usage-scan-join'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {}
  const promise = new Promise<void>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

/** Flush every queued microtask, so a pending join can only have advanced if it truly resumed. */
async function settleMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('joinInFlightScans', () => {
  it('returns without awaiting when nothing is in flight', async () => {
    const current = vi.fn(() => null)
    await joinInFlightScans(current)
    expect(current).toHaveBeenCalledTimes(1)
  })

  it('waits out a scan that starts inside the wake-up window', async () => {
    const first = deferred()
    const second = deferred()
    const queue: (Promise<void> | null)[] = [first.promise, second.promise, null]
    const current = vi.fn(() => queue.shift() ?? null)

    let done = false
    const joining = joinInFlightScans(current).then(() => {
      done = true
    })

    first.resolve()
    await settleMicrotasks()
    // The join woke and re-looked: the second scan is now awaited, so it has not returned.
    expect(done).toBe(false)

    second.resolve()
    await joining
    expect(done).toBe(true)
    // One look per round plus the final empty look that ends the wait.
    expect(current).toHaveBeenCalledTimes(3)
  })

  it('stops waiting after the round cap when floods never end', async () => {
    // Mutation: drop the cap -> a permanent scan flood keeps the exit reading waiting forever.
    const neverEnding = vi.fn(() => Promise.resolve())
    await joinInFlightScans(neverEnding, 3)
    expect(neverEnding).toHaveBeenCalledTimes(3)
  })
})

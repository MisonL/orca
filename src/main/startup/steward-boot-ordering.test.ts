import { beforeEach, describe, expect, it, vi } from 'vitest'

// The lifecycle observer owns its own suite and pulls the daemon provider graph in; here it only has
// to run before the boot, so it is a recording stub.
vi.mock('../steward/run-lifecycle', () => ({ startRunLifecycleObserver: vi.fn(async () => {}) }))

import { startRunLifecycleObserver } from '../steward/run-lifecycle'
import { bootStewardLedgerAfterProviderReady } from './steward-boot-ordering'

/** A promise the test settles by hand, so ordering is observable instead of timed. */
function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolveFn, rejectFn) => {
    resolve = resolveFn
    reject = rejectFn
  })
  return { promise, resolve, reject }
}

/** Let every already-queued microtask run. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('bootStewardLedgerAfterProviderReady', () => {
  beforeEach(() => {
    vi.mocked(startRunLifecycleObserver).mockClear()
  })

  it('subscribes to exits before booting, so an exit during boot is still observed', async () => {
    const order: string[] = []
    vi.mocked(startRunLifecycleObserver).mockImplementationOnce(async () => {
      order.push('observe-exits')
    })
    const boot = vi.fn(async () => {
      order.push('boot')
    })

    await bootStewardLedgerAfterProviderReady(Promise.resolve(), boot)
    // Recovery spawns agents; one of them can exit before boot returns. Subscribed after boot, that
    // exit lands in the gap and its run stays open for ever.
    expect(order).toEqual(['observe-exits', 'boot'])
    expect(startRunLifecycleObserver).toHaveBeenCalledTimes(1)
  })

  it('keeps the observer subscribed when boot failed', async () => {
    const boot = vi.fn(async () => {
      throw new Error('ledger unavailable')
    })

    await expect(bootStewardLedgerAfterProviderReady(Promise.resolve(), boot)).rejects.toThrow(
      'ledger unavailable'
    )
    // The failure is the caller's to handle; the observer is already attached and costs nothing.
    expect(startRunLifecycleObserver).toHaveBeenCalledTimes(1)
  })

  it('still resolves when the observer cannot start', async () => {
    vi.mocked(startRunLifecycleObserver).mockRejectedValueOnce(new Error('no provider'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      bootStewardLedgerAfterProviderReady(Promise.resolve(), async () => {})
    ).resolves.toBeUndefined()
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('does not boot the ledger while the daemon provider is still starting', async () => {
    const provider = deferred()
    const boot = vi.fn(async () => {})
    const pending = bootStewardLedgerAfterProviderReady(provider.promise, boot)

    await flushMicrotasks()
    expect(boot).not.toHaveBeenCalled()

    provider.resolve()
    await pending
    expect(boot).toHaveBeenCalledTimes(1)
  })

  it('boots after the provider is ready, never before it', async () => {
    const order: string[] = []
    const provider = deferred()
    const boot = vi.fn(async () => {
      order.push('boot')
    })
    const pending = bootStewardLedgerAfterProviderReady(
      provider.promise.then(() => {
        order.push('provider-ready')
      }),
      boot
    )

    await flushMicrotasks()
    expect(order).toEqual([])

    provider.resolve()
    await pending
    expect(order).toEqual(['provider-ready', 'boot'])
  })

  it('still boots when the provider never becomes ready within the caller file, once it rejects', async () => {
    const provider = deferred()
    const boot = vi.fn(async () => {})

    const pending = bootStewardLedgerAfterProviderReady(provider.promise, boot)
    await flushMicrotasks()
    expect(boot).not.toHaveBeenCalled()

    // `localPtyProviderReady` races the daemon against a fail-open timeout, so a rejection is the
    // "we could not say, get on with startup" case rather than a reason to skip the ledger.
    provider.reject(new Error('daemon never became ready'))

    await expect(pending).resolves.toBeUndefined()
    expect(boot).toHaveBeenCalledTimes(1)
  })

  it('propagates a boot failure so the caller can keep its own try/catch', async () => {
    const provider = deferred()
    const failure = new Error('ledger unavailable')
    const boot = vi.fn(async () => {
      throw failure
    })

    const pending = bootStewardLedgerAfterProviderReady(provider.promise, boot)
    provider.resolve()

    await expect(pending).rejects.toBe(failure)
  })
})

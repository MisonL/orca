import { describe, expect, it, vi } from 'vitest'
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

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The lifecycle observer owns its own suite and pulls the daemon provider graph in; here it only has
// to run before the boot, so it is a recording stub.
vi.mock('../steward/run-lifecycle', () => ({ startRunLifecycleObserver: vi.fn(async () => {}) }))
// The router owns its wiring and reaches the ledger, the runtime and the tool hooks; here only the
// order of "boot, then start" is under test.
vi.mock('../steward/router/router-runtime', () => ({ startRouterRuntime: vi.fn() }))
vi.mock('../steward/boot', () => ({ bootStewardLedger: vi.fn(async () => {}) }))

import type { LedgerStore } from '../steward/ledger/store'
import type { StewardDispatchRuntime } from '../steward/dispatch/dispatch-task'
import SyncDatabase from '../sqlite/sync-database'
import { bootStewardLedger } from '../steward/boot'
import { getLedger } from '../steward/ledger/ledger-singleton'
import { openLedger } from '../steward/ledger/store'
import { acquireLease, LEASE_HEARTBEAT_MS, LEASE_TTL_MS } from '../steward/lease/steward-lease'
import { startRouterRuntime } from '../steward/router/router-runtime'
import { startRunLifecycleObserver } from '../steward/run-lifecycle'
import {
  bootStewardLedgerAfterProviderReady,
  bootStewardLedgerAndRouter,
  stopStewardRouter
} from './steward-boot-ordering'

vi.mock('../steward/ledger/ledger-singleton', () => ({ getLedger: vi.fn() }))

const dispose = vi.fn()
const store = { listProjects: () => [] } as unknown as LedgerStore
const runtime = {} as StewardDispatchRuntime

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

describe('bootStewardLedgerAndRouter', () => {
  beforeEach(() => {
    stopStewardRouter()
    dispose.mockClear()
    vi.mocked(bootStewardLedger).mockClear()
    vi.mocked(startRunLifecycleObserver).mockReset()
    vi.mocked(startRunLifecycleObserver).mockResolvedValue(undefined)
    vi.mocked(startRouterRuntime).mockReset()
    vi.mocked(startRouterRuntime).mockImplementation(() => ({ dispose }))
    vi.mocked(getLedger).mockReturnValue(store)
  })

  afterEach(() => {
    stopStewardRouter()
  })

  it('still propagates a boot failure, as the ledger did before the router existed', async () => {
    vi.mocked(bootStewardLedger).mockRejectedValueOnce(new Error('ledger unavailable'))

    await expect(bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)).rejects.toThrow(
      'ledger unavailable'
    )
    expect(startRouterRuntime).not.toHaveBeenCalled()
  })

  it('starts the router only after the ledger has booted, on that ledger and that runtime', async () => {
    const order: string[] = []
    vi.mocked(bootStewardLedger).mockImplementationOnce(async () => {
      order.push('boot')
    })
    vi.mocked(startRouterRuntime).mockImplementation(() => {
      order.push('router')
      return { dispose }
    })

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)

    expect(order).toEqual(['boot', 'router'])
    expect(startRouterRuntime).toHaveBeenCalledWith({ store, runtime })
  })

  it('hands the router the budget reader, so §9 reads the same profile block', async () => {
    // Mutation: drop the third argument → the router runs without the dollar gate however the
    // profile is configured, which is exactly the gap this batch closes.
    const budgetSettings = () => ({ enabled: true })
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime, budgetSettings)
    expect(startRouterRuntime).toHaveBeenCalledWith({ store, runtime, budgetSettings })
  })

  it('starts no router without a runtime, and does not throw for it', async () => {
    await expect(bootStewardLedgerAndRouter(Promise.resolve(), () => null)).resolves.toBeUndefined()
    expect(startRouterRuntime).not.toHaveBeenCalled()
  })

  it('starts no router without a booted ledger, and does not throw for it', async () => {
    vi.mocked(getLedger).mockReturnValue(null)
    await expect(
      bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    ).resolves.toBeUndefined()
    expect(startRouterRuntime).not.toHaveBeenCalled()
  })

  it('swallows a router that cannot start, so startup carries on without it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(startRouterRuntime).mockImplementation(() => {
      throw new Error('the wiring could not start')
    })

    await expect(
      bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    ).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith(
      '[steward] router not started; startup continues without it:',
      expect.any(Error)
    )
    error.mockRestore()
  })

  it('replaces a running router instead of stacking a second one', async () => {
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('stops the router once, however often the stop is asked for', async () => {
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    stopStewardRouter()
    stopStewardRouter()
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})

describe('bootStewardLedgerAndRouter under the ledger lease', () => {
  const directories: string[] = []
  const connections: SyncDatabase[] = []

  /** A store whose only real part is the file it was opened on: the lease needs that, nothing else. */
  function fileStore(): { store: LedgerStore; path: string; fence: ReturnType<typeof vi.fn> } {
    const directory = mkdtempSync(join(tmpdir(), 'steward-boot-lease-'))
    directories.push(directory)
    const path = join(directory, 'ledger.db')
    openLedger(path).close()
    const db = new SyncDatabase(path)
    connections.push(db)
    const fence = vi.fn()
    return { store: { db, holdLeaseFence: fence } as unknown as LedgerStore, path, fence }
  }

  function otherProcess(path: string): SyncDatabase {
    const db = new SyncDatabase(path)
    connections.push(db)
    return db
  }

  beforeEach(() => {
    stopStewardRouter()
    dispose.mockClear()
    vi.mocked(bootStewardLedger).mockReset()
    vi.mocked(bootStewardLedger).mockResolvedValue(undefined)
    vi.mocked(startRunLifecycleObserver).mockReset()
    vi.mocked(startRunLifecycleObserver).mockResolvedValue(undefined)
    vi.mocked(startRouterRuntime).mockReset()
    vi.mocked(startRouterRuntime).mockImplementation(() => ({ dispose }))
  })

  afterEach(() => {
    stopStewardRouter()
    vi.useRealTimers()
    for (const db of connections.splice(0)) {
      db.close()
    }
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('takes the lease before starting the router, and fences the store with its token', async () => {
    const { store: leased, fence } = fileStore()
    vi.mocked(getLedger).mockReturnValue(leased)

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)

    // Mutation: start the router without the lease → two hosts judge one ledger, which is what §6.1's
    // 互斥 is about, and `fence` is never called.
    expect(fence).toHaveBeenCalledWith(1)
    expect(startRouterRuntime).toHaveBeenCalledWith({ store: leased, runtime })
  })

  it('leaves the router to the host that holds the lease', async () => {
    const { store: leased, path, fence } = fileStore()
    const now = Date.now()
    expect(
      acquireLease(otherProcess(path), 'orcad-1', 111, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(getLedger).mockReturnValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)

    // Mutation: treat `held` as an error and start anyway → two routers over one ledger, which is
    // exactly the state a `serve --supervise` plus an open window used to produce.
    expect(startRouterRuntime).not.toHaveBeenCalled()
    expect(fence).not.toHaveBeenCalled()
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      'desktop is a viewer: orcad-1 holds the router lease'
    )
    warn.mockRestore()
  })

  it('stops judging when another host takes the lease away', async () => {
    // Only the interval is faked: the takeover below is written with the real clock.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    vi.mocked(getLedger).mockReturnValue(leased)
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(startRouterRuntime).toHaveBeenCalled()

    // A takeover needs the current holder's heartbeat to be stale, so it happens "a minute later".
    const later = Date.now() + LEASE_TTL_MS + 1
    expect(
      acquireLease(otherProcess(path), 'orcad-2', 222, later, later - LEASE_TTL_MS, 1)
    ).toMatchObject({ acquired: true, fencing: 2 })
    vi.advanceTimersByTime(LEASE_HEARTBEAT_MS)

    // Mutation: swallow `false` from the heartbeat → the router keeps ticking with a dead token and
    // every write it makes rolls back on the fence, one console line per tick.
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(fence).toHaveBeenLastCalledWith(null)
  })

  it('runs the router unfenced on a ledger no other process can open', async () => {
    // An in-memory ledger is private to this process: there is no second host for a lease to keep out.
    vi.mocked(getLedger).mockReturnValue(store)
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(startRouterRuntime).toHaveBeenCalledWith({ store, runtime })
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The lifecycle observer owns its own suite and pulls the daemon provider graph in; here it only has
// to run before the open, so it is a recording stub.
vi.mock('../steward/run-lifecycle', () => ({ startRunLifecycleObserver: vi.fn(async () => {}) }))
// The router owns its wiring and reaches the ledger, the runtime and the tool hooks; here only the
// order of "open, lease, recover, start" is under test.
vi.mock('../steward/router/router-runtime', () => ({ startRouterRuntime: vi.fn() }))
vi.mock('../steward/boot', () => ({
  openStewardLedger: vi.fn(async () => null),
  recoverStewardRuns: vi.fn(async () => {})
}))
// The forwarder stays real (its contract has its own suite); only the platform start is controlled,
// so a case can hold it pending across a lease loss.
vi.mock('../steward/triggers/im/im-boot', async (importOriginal) => {
  const actual = await importOriginal<typeof ImBootModule>()
  return { ...actual, startStewardIm: vi.fn() }
})

import type * as ImBootModule from '../steward/triggers/im/im-boot'
import type { LedgerStore } from '../steward/ledger/store'
import type { StewardDispatchRuntime } from '../steward/dispatch/dispatch-task'
import SyncDatabase from '../sqlite/sync-database'
import { openStewardLedger, recoverStewardRuns } from '../steward/boot'
import { openLedger } from '../steward/ledger/store'
import { acquireLease, LEASE_HEARTBEAT_MS, LEASE_TTL_MS } from '../steward/lease/steward-lease'
import { startRouterRuntime } from '../steward/router/router-runtime'
import { startRunLifecycleObserver } from '../steward/run-lifecycle'
import { setStewardChangeNotifier } from '../steward/ledger/change-notifier'
import { startStewardIm } from '../steward/triggers/im/im-boot'
import {
  bootStewardLedgerAfterProviderReady,
  bootStewardLedgerAndRouter,
  stopStewardRouter,
  TAKEOVER_RETRY_MS
} from './steward-boot-ordering'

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

  it('subscribes to exits before opening, so an exit during recovery is still observed', async () => {
    const order: string[] = []
    vi.mocked(startRunLifecycleObserver).mockImplementationOnce(async () => {
      order.push('observe-exits')
    })
    const open = vi.fn(async () => {
      order.push('open')
      return store
    })

    await bootStewardLedgerAfterProviderReady(Promise.resolve(), open)
    // Recovery spawns agents; one of them can exit before the open returns. Subscribed after the
    // open, that exit lands in the gap and its run stays open for ever.
    expect(order).toEqual(['observe-exits', 'open'])
    expect(startRunLifecycleObserver).toHaveBeenCalledTimes(1)
  })

  it('keeps the observer subscribed when the open failed', async () => {
    const open = vi.fn(async (): Promise<LedgerStore | null> => {
      throw new Error('ledger unavailable')
    })

    await expect(bootStewardLedgerAfterProviderReady(Promise.resolve(), open)).rejects.toThrow(
      'ledger unavailable'
    )
    // The failure is the caller's to handle; the observer is already attached and costs nothing.
    expect(startRunLifecycleObserver).toHaveBeenCalledTimes(1)
  })

  it('still resolves when the observer cannot start', async () => {
    vi.mocked(startRunLifecycleObserver).mockRejectedValueOnce(new Error('no provider'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      bootStewardLedgerAfterProviderReady(Promise.resolve(), async () => store)
    ).resolves.toBe(store)
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('does not open the ledger while the daemon provider is still starting', async () => {
    const provider = deferred()
    const open = vi.fn(async () => store as LedgerStore | null)
    const pending = bootStewardLedgerAfterProviderReady(provider.promise, open)

    await flushMicrotasks()
    expect(open).not.toHaveBeenCalled()

    provider.resolve()
    await pending
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('opens after the provider is ready, never before it', async () => {
    const order: string[] = []
    const provider = deferred()
    const open = vi.fn(async () => {
      order.push('open')
      return store as LedgerStore | null
    })
    const pending = bootStewardLedgerAfterProviderReady(
      provider.promise.then(() => {
        order.push('provider-ready')
      }),
      open
    )

    await flushMicrotasks()
    expect(order).toEqual([])

    provider.resolve()
    await pending
    expect(order).toEqual(['provider-ready', 'open'])
  })

  it('still opens when the provider never becomes ready within the caller file, once it rejects', async () => {
    const provider = deferred()
    const open = vi.fn(async () => store as LedgerStore | null)

    const pending = bootStewardLedgerAfterProviderReady(provider.promise, open)
    await flushMicrotasks()
    expect(open).not.toHaveBeenCalled()

    // `localPtyProviderReady` races the daemon against a fail-open timeout, so a rejection is the
    // "we could not say, get on with startup" case rather than a reason to skip the ledger.
    provider.reject(new Error('daemon never became ready'))

    await expect(pending).resolves.toBe(store)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('propagates an open failure so the caller can keep its own try/catch', async () => {
    const provider = deferred()
    const failure = new Error('ledger unavailable')
    const open = vi.fn(async (): Promise<LedgerStore | null> => {
      throw failure
    })

    const pending = bootStewardLedgerAfterProviderReady(provider.promise, open)
    provider.resolve()

    await expect(pending).rejects.toBe(failure)
  })

  it('recovers nothing itself: recovery is the owner’s step, after the lease', async () => {
    await bootStewardLedgerAfterProviderReady(Promise.resolve(), async () => store)
    // Mutation: recover inside the open step → a viewer recovers runs beside its owner, which is
    // exactly the second-host spawn Ruling 3 gates.
    expect(recoverStewardRuns).not.toHaveBeenCalled()
  })
})

describe('bootStewardLedgerAndRouter', () => {
  beforeEach(() => {
    stopStewardRouter()
    dispose.mockClear()
    vi.mocked(openStewardLedger).mockReset()
    vi.mocked(openStewardLedger).mockResolvedValue(store)
    vi.mocked(recoverStewardRuns).mockReset()
    vi.mocked(recoverStewardRuns).mockResolvedValue(undefined)
    vi.mocked(startRunLifecycleObserver).mockReset()
    vi.mocked(startRunLifecycleObserver).mockResolvedValue(undefined)
    vi.mocked(startRouterRuntime).mockReset()
    vi.mocked(startRouterRuntime).mockImplementation(() => ({ dispose }))
    vi.mocked(startStewardIm).mockReset()
  })

  afterEach(() => {
    stopStewardRouter()
  })

  it('still propagates an open failure, as the ledger did before the router existed', async () => {
    vi.mocked(openStewardLedger).mockRejectedValueOnce(new Error('ledger unavailable'))

    await expect(bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)).rejects.toThrow(
      'ledger unavailable'
    )
    expect(startRouterRuntime).not.toHaveBeenCalled()
    expect(recoverStewardRuns).not.toHaveBeenCalled()
  })

  it('starts the router only after the ledger opened, on that ledger and that runtime', async () => {
    const order: string[] = []
    vi.mocked(openStewardLedger).mockImplementationOnce(async () => {
      order.push('open')
      return store
    })
    vi.mocked(startRouterRuntime).mockImplementation(() => {
      order.push('router')
      return { dispose }
    })

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)

    expect(order).toEqual(['open', 'router'])
    expect(startRouterRuntime).toHaveBeenCalledWith({ store, runtime })
  })

  it('hands the router the budget reader, so §9 reads the same profile block', async () => {
    // Mutation: drop the third argument → the router runs without the dollar gate however the
    // profile is configured, which is exactly the gap this batch closes.
    const budgetSettings = () => ({ enabled: true })
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime, budgetSettings)
    expect(startRouterRuntime).toHaveBeenCalledWith({ store, runtime, budgetSettings })
  })

  it('hands the router the folder lookup, so a folder project is placed rather than refused', async () => {
    // Mutation: drop the fifth argument → every folder dispatch is refused on a host that could
    // place it, the gap the C-M4-21 smoke found.
    const folderPathOf = (id: string): string | null => (id === 'abc' ? '/Users/me/folder' : null)
    await bootStewardLedgerAndRouter(
      Promise.resolve(),
      () => runtime,
      undefined,
      undefined,
      folderPathOf
    )
    expect(startRouterRuntime).toHaveBeenCalledWith({ store, runtime, folderPathOf })
  })

  it('starts no router without a runtime, and does not throw for it', async () => {
    await expect(bootStewardLedgerAndRouter(Promise.resolve(), () => null)).resolves.toBeUndefined()
    expect(startRouterRuntime).not.toHaveBeenCalled()
    expect(recoverStewardRuns).not.toHaveBeenCalled()
  })

  it('starts no router without a booted ledger, and does not throw for it', async () => {
    vi.mocked(openStewardLedger).mockResolvedValue(null)
    await expect(
      bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    ).resolves.toBeUndefined()
    expect(startRouterRuntime).not.toHaveBeenCalled()
    expect(recoverStewardRuns).not.toHaveBeenCalled()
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
    vi.mocked(openStewardLedger).mockReset()
    vi.mocked(recoverStewardRuns).mockReset()
    vi.mocked(recoverStewardRuns).mockResolvedValue(undefined)
    vi.mocked(startRunLifecycleObserver).mockReset()
    vi.mocked(startRunLifecycleObserver).mockResolvedValue(undefined)
    vi.mocked(startRouterRuntime).mockReset()
    vi.mocked(startRouterRuntime).mockImplementation(() => ({ dispose }))
    vi.mocked(startStewardIm).mockReset()
  })

  afterEach(() => {
    stopStewardRouter()
    vi.useRealTimers()
    // A case that installs a takeover notifier and fails on an assertion mid-way must not leak it
    // into the next case on this worker; the hook is the only place cleanup is guaranteed to run.
    setStewardChangeNotifier(null)
    for (const db of connections.splice(0)) {
      db.close()
    }
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('takes the lease before starting the router, and fences the store with its token', async () => {
    const { store: leased, fence } = fileStore()
    vi.mocked(openStewardLedger).mockResolvedValue(leased)

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)

    // Mutation: start the router without the lease → two hosts judge one ledger, which is what §6.1's
    // 互斥 is about, and `fence` is never called.
    expect(fence).toHaveBeenCalledWith(1)
    expect(startRouterRuntime).toHaveBeenCalledWith({ store: leased, runtime })
  })

  it('recovers only after the lease, and before the router', async () => {
    const { store: leased, fence } = fileStore()
    const order: string[] = []
    fence.mockImplementation(() => order.push('fence'))
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    vi.mocked(recoverStewardRuns).mockImplementation(async () => {
      order.push('recover')
    })
    vi.mocked(startRouterRuntime).mockImplementation(() => {
      order.push('router')
      return { dispose }
    })

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)

    // Mutation: recover before taking the lease (the boot step's old shape) → a second host recovers
    // the owner's runs, and this order starts with `recover`.
    expect(order).toEqual(['fence', 'recover', 'router'])
    expect(recoverStewardRuns).toHaveBeenCalledWith(leased)
  })

  it('leaves the router to the host that holds the lease, and recovers nothing', async () => {
    const { store: leased, path, fence } = fileStore()
    const now = Date.now()
    // The holder pid is this process's: a fake pid that no OS can have reads as a crashed holder on
    // Linux (ESRCH) and the lease-owner path would take it over at once, which this case must not
    // depend on. Fresh heartbeat + live pid is what makes it a live owner everywhere.
    expect(
      acquireLease(otherProcess(path), 'orcad-1', process.pid, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)

    // Mutation: treat `held` as an error and start anyway → two routers over one ledger, which is
    // exactly the state a `serve --supervise` plus an open window used to produce.
    expect(startRouterRuntime).not.toHaveBeenCalled()
    expect(fence).not.toHaveBeenCalled()
    // Ruling 3: a viewer recovers nothing. Mutation: recover before the lease → this is called.
    expect(recoverStewardRuns).not.toHaveBeenCalled()
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      'desktop is a viewer: orcad-1 holds the router lease'
    )
    warn.mockRestore()
  })

  it('stops judging when another host takes the lease away', async () => {
    // Only the interval is faked: the takeover below is written with the real clock.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(startRouterRuntime).toHaveBeenCalled()

    // A takeover needs the current holder's heartbeat to be stale, so it happens "a minute later".
    const later = Date.now() + LEASE_TTL_MS + 1
    expect(
      acquireLease(otherProcess(path), 'orcad-2', process.pid, later, later - LEASE_TTL_MS, 1)
    ).toMatchObject({ acquired: true, fencing: 2 })
    vi.advanceTimersByTime(LEASE_HEARTBEAT_MS)

    // Mutation: swallow `false` from the heartbeat → the router keeps ticking with a dead token and
    // every write it makes rolls back on the fence, one console line per tick.
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(fence).toHaveBeenLastCalledWith(null)
  })

  it('keeps an IM runtime closed when the lease is lost while it is still starting', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const starting = deferred<Awaited<ReturnType<typeof startStewardIm>>>()
    vi.mocked(startStewardIm).mockReturnValue(starting.promise)
    const booted = bootStewardLedgerAndRouter(
      Promise.resolve(),
      () => runtime,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ enabled: true, connections: [] })
    )
    await flushMicrotasks()
    expect(startStewardIm).toHaveBeenCalledTimes(1)

    // Another host takes the lease away while the platform connection is still coming up.
    const later = Date.now() + LEASE_TTL_MS + 1
    expect(
      acquireLease(otherProcess(path), 'orcad-2', process.pid, later, later - LEASE_TTL_MS, 1)
    ).toMatchObject({ acquired: true, fencing: 2 })
    vi.advanceTimersByTime(LEASE_HEARTBEAT_MS)
    await flushMicrotasks()
    expect(dispose).toHaveBeenCalledTimes(1)

    // The start lands after this host stopped judging: the handle must be closed on arrival.
    // Mutation: drop the epoch check after the start → the bot lives on beside the new owner.
    const handle = {
      stop: vi.fn(async () => {}),
      writeBackAnswer: vi.fn(async () => {}),
      notifyScheduleFired: vi.fn(async () => {})
    }
    starting.resolve(handle)
    await booted
    expect(handle.stop).toHaveBeenCalled()
    expect(fence).toHaveBeenLastCalledWith(null)
  })

  it('runs the router unfenced on a ledger no other process can open, and recovers it', async () => {
    // An in-memory ledger is private to this process: there is no second host for a lease to keep out.
    vi.mocked(openStewardLedger).mockResolvedValue(store)
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(startRouterRuntime).toHaveBeenCalledWith({ store, runtime })
    // The private ledger's host is its owner by construction, so it recovers like any owner.
    expect(recoverStewardRuns).toHaveBeenCalledWith(store)
  })

  // §6.1 Ruling 2, closed here: a viewer used to never re-attempt the lease, so a desktop left open
  // while its owner died stayed unhosted until the app restarted. These cases fake the retry clock and
  // age the real lease row, so the takeover is driven by staleness, not by waiting out 60s.
  it('takes the lease back once the owner’s heartbeat goes stale, and tells the panes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    const now = Date.now()
    // A live owner with a fresh beat: the desktop must stay a viewer at boot (pid = this process, so
    // the crash-takeover path stays out of the way and only the aged beat below frees the lease).
    expect(
      acquireLease(otherProcess(path), 'orcad-1', process.pid, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pushed = vi.fn()
    setStewardChangeNotifier(pushed)

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(startRouterRuntime).not.toHaveBeenCalled()

    // Retry fires while the beat is still fresh: nothing is taken, or the desktop would displace a
    // working owner. Mutation: retry acquires regardless of staleness → the router starts here.
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
    await flushMicrotasks()
    expect(startRouterRuntime).not.toHaveBeenCalled()

    // The owner’s beat stops; its heartbeat ages out, and the next retry takes the ledger over.
    otherProcess(path)
      .prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1')
      .run(Date.now() - LEASE_TTL_MS - 1)
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
    await flushMicrotasks()

    // Mutation: never retry (the Ruling-2 shape) → the router is still not started and the fence unset.
    expect(startRouterRuntime).toHaveBeenCalledWith({ store: leased, runtime })
    expect(fence).toHaveBeenCalledWith(2) // fencing bumps from the owner’s 1
    expect(recoverStewardRuns).toHaveBeenCalledWith(leased)
    expect(pushed).toHaveBeenCalledWith('all', undefined)
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'took the router lease over'
    )
    setStewardChangeNotifier(null)
    warn.mockRestore()
  })

  it('watches again after losing the lease, rather than stalling with no router for good', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(startRouterRuntime).toHaveBeenCalledTimes(1)

    // A live owner takes the ledger back: the desktop stops judging (beat sees a stale token).
    const later = Date.now() + LEASE_TTL_MS + 1
    expect(
      acquireLease(otherProcess(path), 'orcad-2', 222, later, later - LEASE_TTL_MS, 1)
    ).toMatchObject({ acquired: true, fencing: 2 })
    vi.advanceTimersByTime(LEASE_HEARTBEAT_MS)
    await flushMicrotasks()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(fence).toHaveBeenLastCalledWith(null)

    // Then that owner dies too. The desktop is a viewer watching again; its beat aged out, so the next
    // retry reclaims it. Mutation: losing the lease never re-arms the retry → no second takeover.
    otherProcess(path)
      .prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1')
      .run(Date.now() - LEASE_TTL_MS - 1)
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
    await flushMicrotasks()

    expect(startRouterRuntime).toHaveBeenCalledTimes(2)
    expect(fence).toHaveBeenLastCalledWith(3) // fencing bumped past the viewer’s 2
    warn.mockRestore()
  })

  it('releases the lease and keeps watching when the takeover wiring throws', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    const now = Date.now()
    expect(
      acquireLease(otherProcess(path), 'orcad-1', process.pid, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(startRouterRuntime).not.toHaveBeenCalled()

    // The owner dies, the retry wins the lease — and then the router wiring fails.
    vi.mocked(startRouterRuntime).mockImplementationOnce(() => {
      throw new Error('the wiring could not start')
    })
    otherProcess(path)
      .prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1')
      .run(Date.now() - LEASE_TTL_MS - 1)
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
    await flushMicrotasks()

    // Mutation: let the throw escape → the heartbeat keeps a lease with no router, and the timer's
    // rejection is unhandled; the fence is never lifted.
    expect(error).toHaveBeenCalledWith(
      '[steward] takeover failed; releasing the lease and retrying:',
      expect.any(Error)
    )
    expect(fence).toHaveBeenLastCalledWith(null)

    // Watching resumed: a later retry with wiring in order takes it and judges.
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
    await flushMicrotasks()
    expect(startRouterRuntime).toHaveBeenCalledWith({ store: leased, runtime })
    error.mockRestore()
    warn.mockRestore()
  })

  // Sixth-review round 1: the takeover await is a window. The lease is won, the fence is up, and
  // recovery is still running — and a live host takes the token back. Without a generation check,
  // the resuming takeover starts a router whose fence is already null, which is a second judge.
  it('abandons the takeover when the lease is retaken during recovery', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    const now = Date.now()
    expect(
      acquireLease(otherProcess(path), 'orcad-1', process.pid, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pushed = vi.fn()
    setStewardChangeNotifier(pushed)
    const recovery = deferred()
    vi.mocked(recoverStewardRuns).mockReturnValueOnce(recovery.promise)

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    otherProcess(path)
      .prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1')
      .run(Date.now() - LEASE_TTL_MS - 1)
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
    await flushMicrotasks()
    // The takeover won the lease (fence up) and is awaiting recovery.
    expect(fence).toHaveBeenCalledWith(2)

    // A live host retakes the token; the desktop's new beat sees it before recovery lands.
    const later = Date.now() + LEASE_TTL_MS + 1
    expect(
      acquireLease(otherProcess(path), 'orcad-3', process.pid, later, later - LEASE_TTL_MS, 2)
    ).toMatchObject({ acquired: true, fencing: 3 })
    vi.advanceTimersByTime(LEASE_HEARTBEAT_MS)
    await flushMicrotasks()

    // Recovery finishes now. Mutation: start the router unconditionally after the await → it ticks
    // with no fence (assertLeaseFence lets every null-fence write through) beside the new owner.
    recovery.resolve()
    await flushMicrotasks()
    expect(startRouterRuntime).not.toHaveBeenCalled()
    expect(pushed).not.toHaveBeenCalled()
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
      'took the router lease over'
    )
    setStewardChangeNotifier(null)
    warn.mockRestore()
  })

  it('abandons the takeover when a second boot supersedes it during recovery', async () => {
    // The other half of the generation guard: this window closes with NO lease loss — nobody took
    // the token back, no `onLost` fired. The first takeover is only superseded by the second boot's
    // stop. Mutating `ownershipEpoch += 1` into `onLost` keeps the retaken-lease case green and
    // reddens this one: the resumed takeover would judge beside the boot that replaced it.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    const now = Date.now()
    expect(
      acquireLease(otherProcess(path), 'orcad-1', process.pid, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const firstRecovery = deferred()
    vi.mocked(recoverStewardRuns).mockReturnValueOnce(firstRecovery.promise)

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    otherProcess(path)
      .prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1')
      .run(Date.now() - LEASE_TTL_MS - 1)
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
    await flushMicrotasks()
    expect(fence).toHaveBeenCalledWith(2) // the takeover won and is awaiting recovery

    // A second boot arrives while the first still waits: its stop supersedes the takeover in flight.
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(fence).toHaveBeenLastCalledWith(null) // the stop lifted the first takeover's fence

    // The first recovery lands now. The token it won belongs to a boot that no longer exists.
    firstRecovery.resolve()
    await flushMicrotasks()
    expect(startRouterRuntime).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('abandons the takeover when a plain stop lands during recovery', async () => {
    // The third shape of the same window: no lease loss, no second boot — just an explicit stop.
    // Mutating the bump into `startViewerRetry` keeps every other case green (every takeover there
    // passes through a re-arm); only a stop that never re-arms catches it.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    const now = Date.now()
    expect(
      acquireLease(otherProcess(path), 'orcad-1', process.pid, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recovery = deferred()
    vi.mocked(recoverStewardRuns).mockReturnValueOnce(recovery.promise)

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    otherProcess(path)
      .prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1')
      .run(Date.now() - LEASE_TTL_MS - 1)
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
    await flushMicrotasks()
    expect(fence).toHaveBeenCalledWith(2) // the takeover won and is awaiting recovery

    stopStewardRouter()
    expect(fence).toHaveBeenLastCalledWith(null)

    recovery.resolve()
    await flushMicrotasks()
    expect(startRouterRuntime).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('releases the lease and starts watching when the initial owner cannot wire the router', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(startRouterRuntime).mockImplementationOnce(() => {
      throw new Error('the wiring could not start')
    })

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    // Mutation: swallow the throw as before → the heartbeat keeps beating a lease with no router on
    // it, every other host is locked out for ever, and no retry can fix what this one broke.
    expect(error).toHaveBeenCalledWith(
      '[steward] router not started; startup continues without it:',
      expect.any(Error)
    )
    expect(fence).toHaveBeenLastCalledWith(null)

    otherProcess(path)
      .prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1')
      .run(Date.now() - LEASE_TTL_MS - 1)

    // The beat is gone, so the row is stale and the desktop's own watcher takes the lease back.
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
    await flushMicrotasks()
    expect(startRouterRuntime).toHaveBeenCalledTimes(2)
    expect(fence).toHaveBeenLastCalledWith(2) // its own token, bumped past the abandoned 1
    error.mockRestore()
    warn.mockRestore()
  })

  it('stops the old watcher when a boot declines, without opening a takeover hole', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path } = fileStore()
    const now = Date.now()
    expect(
      acquireLease(otherProcess(path), 'orcad-1', process.pid, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    expect(startRouterRuntime).not.toHaveBeenCalled()

    // A later boot declines the ledger; its early return must not leave the old watcher armed.
    vi.mocked(openStewardLedger).mockResolvedValueOnce(null)
    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)

    // Mutation: early-return before the stop → the orphan watcher keeps retrying against a boot
    // that decided there is no steward this run.
    otherProcess(path)
      .prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1')
      .run(Date.now() - LEASE_TTL_MS - 1)
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS * 2)
    await flushMicrotasks()
    expect(startRouterRuntime).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('waits out a runtime thunk that throws, without an unhandled rejection', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path } = fileStore()
    const now = Date.now()
    expect(
      acquireLease(otherProcess(path), 'orcad-1', process.pid, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // The boot read is fine; the first retry's read throws; the second answers the runtime again.
      let reads = 0
      const flaky = () => {
        reads += 1
        if (reads === 2) {
          throw new Error('state read exploded')
        }
        return runtime
      }
      await bootStewardLedgerAndRouter(Promise.resolve(), flaky)

      otherProcess(path)
        .prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1')
        .run(Date.now() - LEASE_TTL_MS - 1)
      vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
      await flushMicrotasks()
      // Mutation: read the runtime outside the try → the timer callback rejects unhandled.
      expect(startRouterRuntime).not.toHaveBeenCalled()
      expect(unhandled).not.toHaveBeenCalled()

      vi.advanceTimersByTime(TAKEOVER_RETRY_MS)
      await flushMicrotasks()
      expect(startRouterRuntime).toHaveBeenCalledWith({ store: leased, runtime })
    } finally {
      process.off('unhandledRejection', unhandled)
      warn.mockRestore()
    }
  })

  it('does not take the ledger over while the owner keeps beating', async () => {
    // The viewer must not displace a healthy owner: it retries, and every retry sees a fresh beat.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { store: leased, path, fence } = fileStore()
    const now = Date.now()
    expect(
      acquireLease(otherProcess(path), 'orcad-1', process.pid, now, now - LEASE_TTL_MS, 0)
    ).toMatchObject({ acquired: true })
    vi.mocked(openStewardLedger).mockResolvedValue(leased)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await bootStewardLedgerAndRouter(Promise.resolve(), () => runtime)
    // Several retry periods, the owner’s beat never aged: still a viewer, no fence, no router.
    vi.advanceTimersByTime(TAKEOVER_RETRY_MS * 5)
    await flushMicrotasks()

    expect(startRouterRuntime).not.toHaveBeenCalled()
    expect(fence).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

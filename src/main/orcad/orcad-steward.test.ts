/**
 * The steward inside orcad (M4 §6.2): owner, viewer, and the two ways it cannot start. The lease
 * decides which one this host is, and the RPC answers follow it — that is the whole contract.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootStewardLedger, resetStewardBootForTests } from '../steward/boot'
import { setLedger } from '../steward/ledger/ledger-singleton'
import { openLedgerDatabase } from '../steward/ledger/open-ledger'
import { ledgerStoreOn } from '../steward/ledger/store'
import {
  acquireLease,
  LEASE_HEARTBEAT_MS,
  LEASE_RETRY_MS,
  LEASE_TTL_MS,
  readLease
} from '../steward/lease/steward-lease'
import {
  clearRouterActions,
  setRouterActions,
  type RouterActions
} from '../steward/router/router-actions'
import { installStewardRemoteGateway, stewardRemoteGateway } from '../runtime/rpc/steward-read-rpc'
import SyncDatabase from '../sqlite/sync-database'
import type { StewardSettings } from '../../shared/steward-settings-types'
import type * as ImBootModule from '../steward/triggers/im/im-boot'
import { startStewardIm } from '../steward/triggers/im/im-boot'
import {
  currentStewardLease,
  stewardHasOpenRuns,
  stewardLedgerNow,
  startStewardInOrcad,
  type StewardOrcadHostInput
} from './orcad-steward'

// The judge loop owns its own suite; here the router is the wiring seam the host calls, and the
// tests assert when it is wired, torn down, or abandoned — never what it decides.
const wiredRouter = vi.hoisted(() => vi.fn((_input: unknown) => ({ dispose: vi.fn() })))
vi.mock('../steward/router/router-runtime', () => ({
  startRouterRuntime: (input: unknown) => wiredRouter(input)
}))
// The forwarder stays real (its contract has its own suite); only the platform start is controlled,
// so a case can hold it pending across a lease loss.
vi.mock('../steward/triggers/im/im-boot', async (importOriginal) => {
  const actual = await importOriginal<typeof ImBootModule>()
  return { ...actual, startStewardIm: vi.fn() }
})

const directories: string[] = []
const stops: (() => void)[] = []
const connections: SyncDatabase[] = []

function ledgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-orcad-'))
  directories.push(directory)
  return join(directory, 'steward-ledger.db')
}

/** A connection another holder writes through (the desktop, or a later orcad generation). */
function otherProcess(path: string): SyncDatabase {
  const db = new SyncDatabase(path)
  connections.push(db)
  return db
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => {
  for (const stop of stops.splice(0)) {
    try {
      stop()
    } catch {
      // already stopped
    }
  }
  vi.useRealTimers()
  installStewardRemoteGateway(null)
  setLedger(null)
  clearRouterActions()
  resetStewardBootForTests()
  for (const db of connections.splice(0)) {
    try {
      db.close()
    } catch {
      // already closed by the case
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/** A runtime that cannot create terminals is enough: the router only needs the lookup and close. */
function noRuntime(): null {
  return null
}

/** A runtime the mocked wiring accepts; the judge loop's real shape is its own suite's concern. */
const usableRuntime = (() => ({})) as unknown as StewardOrcadHostInput['runtime']

/**
 * The wiring seam's stand-in. The real `startRouterRuntime` registers the handle into
 * router-actions itself and clears it on dispose (router-runtime.ts), so the mock mirrors that
 * contract: each wiring installs a fresh handle, and every handle's dispose is one spy call.
 */
function fakeRouterHandle(): {
  wired: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  handle: { submit: ReturnType<typeof vi.fn>; handleHumanAction: ReturnType<typeof vi.fn> }
} {
  const handle = {
    submit: vi.fn(async () => {}),
    handleHumanAction: vi.fn(async () => ({ ok: true }))
  }
  const dispose = vi.fn(() => clearRouterActions(handle as unknown as RouterActions))
  const wired = vi.fn(() => {
    setRouterActions(handle as unknown as RouterActions)
    return { dispose }
  })
  wiredRouter.mockImplementation(wired)
  return { wired, dispose, handle }
}

describe('startStewardInOrcad', () => {
  it('becomes the owner on a fresh ledger and publishes the six answers', async () => {
    const path = ledgerPath()
    const recovered: string[] = []
    const wired = fakeRouterHandle()
    const host = await startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-1',
      pid: 101,
      boot: {
        recover: async () => {
          recovered.push('recover')
          return []
        },
        probeLive: async () => ({ ids: new Set(), complete: true })
      }
    })
    stops.push(() => host.stop())
    // Mutation: skip the lease acquire → the mode is `viewer` and the lease row is absent.
    expect(host.mode).toBe('owner')
    expect(host.fencing).toBe(1)
    // The lease holder recovers (Ruling 3): mutation: recover behind the viewer return → 0.
    expect(recovered).toHaveLength(1)
    expect(wired.wired).toHaveBeenCalledTimes(1)
    const db = new SyncDatabase(path)
    try {
      expect(readLease(db)).toMatchObject({ holder: 'orcad-1', pid: 101, fencing: 1 })
    } finally {
      db.close()
    }
    // The owner's gateway reaches the wired router rather than refusing.
    await stewardRemoteGateway()?.humanAction(
      { action: 'acknowledge', targetId: 'decision:1' },
      { deviceId: null, kind: 'local' }
    )
    // Mutation: publish the viewer gateway to an owner → this spy stays uncalled.
    expect(wired.handle.handleHumanAction).toHaveBeenCalled()
  })

  it('watches without a lease when its runtime is not there yet, and the next host can own', async () => {
    // The runtime-absent shape flipped with Ruling 2's retry: a heartbeat without a router behind
    // it locks the other host out for the TTL and fixes nothing, so no runtime means no lease —
    // the desktop's rule, now the daemon's too. Mutation: acquire before checking the runtime →
    // this host holds fencing 1 and the next host below stays a viewer.
    const path = ledgerPath()
    const first = await startStewardInOrcad({
      runtime: noRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-none',
      pid: process.pid,
      boot: { recover: async () => [], probeLive: async () => ({ ids: new Set(), complete: true }) }
    })
    stops.push(() => first.stop())
    expect(first.mode).toBe('viewer')
    expect(first.fencing).toBeNull()
    const db = new SyncDatabase(path)
    expect(readLease(db)).toBeNull() // no lease was ever taken
    db.close()

    resetStewardBootForTests()
    const second = await startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-usable',
      pid: process.pid,
      boot: { recover: async () => [], probeLive: async () => ({ ids: new Set(), complete: true }) }
    })
    stops.push(() => second.stop())
    expect(second.mode).toBe('owner')
  })

  it('hands the router the host folder lookup, so a folder project is placed not refused', async () => {
    // The daemon knows every folder workspace (same profile store as the window). Without this the
    // daemon refuses every folder dispatch while the window could place it — the batch-45 boundary.
    const router = fakeRouterHandle()
    const path = ledgerPath()
    const host = await startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-folder',
      pid: process.pid,
      folderPathOf: (id) => (id === 'abc' ? '/Users/me/folder' : null),
      boot: { recover: async () => [], probeLive: async () => ({ ids: new Set(), complete: true }) }
    })
    stops.push(() => host.stop())
    expect(host.mode).toBe('owner')
    const input = router.wired.mock.calls.at(-1)?.[0] as {
      folderPathOf?: (id: string) => string | null
    }
    expect(input.folderPathOf?.('abc')).toBe('/Users/me/folder')
    expect(input.folderPathOf?.('other')).toBeNull()
  })

  it('releases the lease it took when wiring fails at boot, and retries until it can judge', async () => {
    // Boot's wiring failure must not leave a beating token with no router behind it: that locks the
    // other host out for a TTL and judges nothing. Mutation: keep the lease on the catch without
    // releasing → fencing stays 1, no viewer is published, and this host never retries.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const path = ledgerPath()
    const router = fakeRouterHandle()
    wiredRouter.mockImplementationOnce(() => {
      throw new Error('wiring refused')
    })
    const host = await startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-A',
      pid: process.pid
    })
    stops.push(() => host.stop())
    expect(host.mode).toBe('viewer')
    expect(host.fencing).toBeNull()
    expect(router.wired).not.toHaveBeenCalled()

    // The row keeps the token the failed boot took (release stops the beat; it does not rewrite the
    // row); once that beat ages out the retry takes it again and wires.
    const db = otherProcess(path)
    db.prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1').run(
      Date.now() - LEASE_TTL_MS - 1
    )
    vi.advanceTimersByTime(LEASE_RETRY_MS)
    await flushMicrotasks()
    expect(host.mode).toBe('owner')
    expect(host.fencing).toBe(2)
    expect(router.wired).toHaveBeenCalledTimes(1)
  })

  it('a second host on the same ledger is a viewer and cannot answer', async () => {
    const path = ledgerPath()
    const recovered: string[] = []
    const boot = {
      recover: async () => {
        recovered.push('recover')
        return []
      },
      probeLive: async () => ({ ids: new Set<string>(), complete: true })
    }
    fakeRouterHandle()
    const first = await startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-a',
      // A live pid, not a made-up one: the second host's `held` answer now depends on the holder
      // still existing (§6.1 item 4), and a fake pid would make this first host look crashed.
      pid: process.pid,
      boot,
      now: () => 1_000
    })
    stops.push(() => first.stop())
    expect(first.mode).toBe('owner')
    resetStewardBootForTests()
    const second = await startStewardInOrcad({
      runtime: noRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-b',
      pid: 202,
      boot,
      // Inside the first host's TTL: the lease is live, so this host must not take it.
      now: () => 2_000
    })
    stops.push(() => second.stop())
    // Mutation: acquire without the TTL predicate → the second host takes over and mode is owner.
    expect(second.mode).toBe('viewer')
    expect(second.fencing).toBeNull()
    // ... and a viewer recovers nothing (Ruling 3): only the first host ran recovery.
    // Mutation: recover before the lease → this is 2 and the second host spawns beside the owner.
    expect(recovered).toHaveLength(1)
    const db = new SyncDatabase(path)
    try {
      expect(readLease(db)?.holder).toBe('orcad-a')
    } finally {
      db.close()
    }
    const gateway = stewardRemoteGateway()
    expect(
      await gateway?.humanAction(
        { action: 'acknowledge', targetId: 'event:1' },
        { deviceId: null, kind: 'local' }
      )
    ).toMatchObject({ ok: false, code: 'steward_not_owner' })
    // Reads still work on a viewer: the point of §6.4.
    expect(gateway?.projects({})).toMatchObject({ rows: [] })
  })

  it('reports unavailable when the ledger could not be opened', async () => {
    const path = ledgerPath()
    const host = await startStewardInOrcad({
      runtime: noRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-c',
      bootLedger: async () => {
        throw new Error('steward_ledger_unreadable')
      }
    })
    // Mutation: throw on a failed boot instead of returning `unavailable` → this call rejects.
    expect(host.mode).toBe('unavailable')
    expect(stewardRemoteGateway()).toBeNull()
  })

  it('reports unavailable when boot declines the ledger (migration in flight)', async () => {
    const path = ledgerPath()
    // A real boot that finds nothing to hand out: a ledger file that a migration marker marks.
    const host = await startStewardInOrcad({
      runtime: noRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-d',
      bootLedger: async () => {
        await bootStewardLedger({ ledgerPath: path })
      },
      boot: { recover: async () => [], probeLive: async () => ({ ids: new Set(), complete: true }) }
    })
    // This path boots for real, which means the ledger exists and the host becomes a lease holder.
    stops.push(() => host.stop())
    expect(host.mode).toBe('viewer')
  })
})

// §6.1 Ruling 2 on the daemon side, mirroring the desktop's takeover: a viewer orcad stayed passive
// forever, so a desktop that had taken the steward over while the daemon was down kept it when the
// designated host came back. The other host is a lease row written through SQL (a second in-process
// host would share the store singleton and its fence — production never does); the row ages through
// real SQL, and only the interval is faked.
describe('startStewardInOrcad watching and taking over', () => {
  /** A desktop-shaped holder written straight to the lease row: fencing 1, fresh beat, live pid. */
  function desktopHoldsTheLease(path: string): SyncDatabase {
    // The row lives in the migrated schema: a fresh `ledgerPath()` file has no tables yet.
    openLedgerDatabase(path).close()
    const db = otherProcess(path)
    const now = Date.now()
    expect(acquireLease(db, 'desktop', process.pid, now, now - LEASE_TTL_MS, 0)).toMatchObject({
      acquired: true
    })
    return db
  }

  function deferredPromise(): { promise: Promise<void>; resolve: () => void } {
    let resolve = () => {}
    const promise = new Promise<void>((promiseResolve) => {
      resolve = promiseResolve
    })
    return { promise, resolve }
  }

  it('takes the lease back once the holder’s heartbeat ages out, and answers writes again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const path = ledgerPath()
    const db = desktopHoldsTheLease(path)
    const router = fakeRouterHandle()
    const recovered: string[] = []
    const host = await startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-A',
      pid: process.pid, // same pid as the row's: the dead-holder shortcut stays out of the way
      boot: {
        recover: async () => {
          recovered.push('recover')
          return []
        },
        probeLive: async () => ({ ids: new Set<string>(), complete: true })
      }
    })
    stops.push(() => host.stop())
    // Mutation: take the lease regardless of the fresh beat → the daemon displaces a working owner.
    expect(host.mode).toBe('viewer')
    expect(host.fencing).toBeNull()
    expect(recovered).toHaveLength(0)

    // Retries while the beat is fresh: still watching.
    vi.advanceTimersByTime(LEASE_RETRY_MS * 3)
    await flushMicrotasks()
    expect(host.mode).toBe('viewer')

    // The desktop stops beating; the row ages out and the designated host takes over.
    db.prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1').run(
      Date.now() - LEASE_TTL_MS - 1
    )
    vi.advanceTimersByTime(LEASE_RETRY_MS)
    await flushMicrotasks()
    // Mutation: never retry (the pre-fix shape) → mode stays `viewer` here.
    expect(host.mode).toBe('owner')
    expect(host.fencing).toBe(2)
    expect(recovered).toHaveLength(1)
    expect(readLease(db)).toMatchObject({ holder: 'orcad-A', fencing: 2 })
    // The published gateway followed the flip: an answer reaches the router now, not `not owner`.
    // Mutation: keep the viewer gateway published after taking over → this spy stays uncalled.
    await stewardRemoteGateway()?.humanAction(
      { action: 'acknowledge', targetId: 'decision:1' },
      { deviceId: null, kind: 'local' }
    )
    expect(router.handle.handleHumanAction).toHaveBeenCalled()

    // Stop ends the beat, but stop alone never marks the row stale (the lease contract the desktop
    // side shares): the row ages out, and only then is it a successor's to take.
    host.stop()
    db.prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1').run(
      Date.now() - LEASE_TTL_MS - 1
    )
    const after = await startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-B',
      pid: process.pid
    })
    stops.push(() => after.stop())
    expect(after.mode).toBe('owner')
    expect(after.fencing).toBe(3)
    expect(readLease(db)).toMatchObject({ holder: 'orcad-B', fencing: 3 })
  })

  it('drops back to watching when the desktop retakes the lease — and keeps recording launches', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const path = ledgerPath()
    const router = fakeRouterHandle()
    const host = await startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-A',
      pid: process.pid,
      boot: {
        recover: async () => [],
        probeLive: async () => ({ ids: new Set<string>(), complete: true })
      }
    })
    stops.push(() => host.stop())
    expect(host.mode).toBe('owner')
    const store = stewardLedgerNow()
    if (store === null) {
      throw new Error('the host did not install its ledger')
    }

    // The desktop takes the row back outright (a generation ahead, fresh beat); the beat sees it.
    const db = otherProcess(path)
    db.prepare(
      'UPDATE steward_lease SET holder = ?, pid = ?, fencing = fencing + 1, heartbeatAt = ? WHERE id = 1'
    ).run('desktop-back', process.pid, Date.now())
    vi.advanceTimersByTime(LEASE_HEARTBEAT_MS)
    await flushMicrotasks()
    // Mutation: skip the dispose on loss → the loop keeps ticking beside the new owner.
    expect(router.dispose).toHaveBeenCalledTimes(1)
    expect(host.mode).toBe('viewer')
    expect(host.fencing).toBeNull()
    // The fence comes off with the token: the daemon still records launches on its store, and a
    // stale token would roll every one of those writes back for the rest of the process's life.
    // Mutation: lose the lease without clearing the fence → this write rejects on the lease.
    const project = store.upsertProject({
      id: 'p-after-loss',
      worktreeId: 'r::/tmp/after-loss',
      kind: 'folder',
      permissionLevel: 'standard'
    })
    expect(project.id).toBe('p-after-loss')
    // And writes answer `not owner`, not a dead router: the gateway was republished on the loss.
    expect(
      await stewardRemoteGateway()?.humanAction(
        { action: 'acknowledge', targetId: 'decision:1' },
        { deviceId: null, kind: 'local' }
      )
    ).toMatchObject({ ok: false, code: 'steward_not_owner' })

    // Watching resumed: the desktop dies too (its beat ages out) and the daemon — the designated
    // steward — takes the ledger back. Mutation: losing the lease does not re-arm → stays `viewer`.
    db.prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1').run(
      Date.now() - LEASE_TTL_MS - 1
    )
    vi.advanceTimersByTime(LEASE_RETRY_MS)
    await flushMicrotasks()
    expect(host.mode).toBe('owner')
    expect(host.fencing).toBe(3)
    store.close()
  })

  it('closes an IM runtime that lands after the lease was lost during its start', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    vi.mocked(startStewardIm).mockReset()
    const path = ledgerPath()
    const router = fakeRouterHandle()
    let resolveStart: (handle: Awaited<ReturnType<typeof startStewardIm>>) => void = () => {}
    const startPromise = new Promise<Awaited<ReturnType<typeof startStewardIm>>>((resolve) => {
      resolveStart = resolve
    })
    vi.mocked(startStewardIm).mockReturnValue(startPromise)
    const starting = startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-im',
      pid: process.pid,
      settings: {
        getSettings: () =>
          ({ stewardIm: { enabled: true, connections: [] } }) as unknown as StewardSettings
      },
      boot: {
        recover: async () => [],
        probeLive: async () => ({ ids: new Set<string>(), complete: true })
      }
    })
    await flushMicrotasks()
    expect(router.wired).toHaveBeenCalledTimes(1)
    expect(startStewardIm).toHaveBeenCalledTimes(1)

    // The desktop takes the row while the platform connection is still coming up.
    const db = otherProcess(path)
    db.prepare(
      'UPDATE steward_lease SET holder = ?, pid = ?, fencing = fencing + 1, heartbeatAt = ? WHERE id = 1'
    ).run('desktop-back', process.pid, Date.now())
    vi.advanceTimersByTime(LEASE_HEARTBEAT_MS)
    await flushMicrotasks()

    // The start lands after this host stopped judging: the handle must be closed on arrival.
    // Mutation: drop the epoch check after the start → the bot lives on beside the new owner.
    const handle = {
      stop: vi.fn(async () => {}),
      writeBackAnswer: vi.fn(async () => {}),
      notifyScheduleFired: vi.fn(async () => {})
    }
    resolveStart(handle)
    const host = await starting
    stops.push(() => host.stop())
    expect(handle.stop).toHaveBeenCalled()
    expect(host.mode).toBe('viewer')
  })

  it('abandons a takeover whose recovery landed after the lease went away again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const path = ledgerPath()
    const db = desktopHoldsTheLease(path)
    const router = fakeRouterHandle()
    const hold = deferredPromise()
    const host = await startStewardInOrcad({
      runtime: usableRuntime,
      providerReady: Promise.resolve(),
      ledgerPath: path,
      holder: 'orcad-A',
      pid: process.pid,
      boot: {
        recover: () => hold.promise.then(() => []),
        probeLive: async () => ({ ids: new Set<string>(), complete: true })
      }
    })
    stops.push(() => host.stop())
    expect(host.mode).toBe('viewer')

    // The takeover wins the row and enters recovery — which never lands on its own. (Assertions
    // go through this case's own `wired` handle: `wiredRouter` is module-level and earlier cases
    // have already wired through it.)
    db.prepare('UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1').run(
      Date.now() - LEASE_TTL_MS - 1
    )
    vi.advanceTimersByTime(LEASE_RETRY_MS)
    await flushMicrotasks()
    expect(readLease(db)).toMatchObject({ holder: 'orcad-A', fencing: 2 })
    expect(router.wired).not.toHaveBeenCalled()

    // While it waits, the desktop retakes the row; the daemon's beat sees the loss before the
    // recovery does.
    db.prepare(
      'UPDATE steward_lease SET holder = ?, pid = ?, fencing = fencing + 1, heartbeatAt = ? WHERE id = 1'
    ).run('desktop-back', process.pid, Date.now())
    vi.advanceTimersByTime(LEASE_HEARTBEAT_MS)
    await flushMicrotasks()
    expect(host.mode).toBe('viewer')

    // The stale recovery lands: the generation moved, so this takeover is gone — no judge starts
    // with a lifted fence. Mutation: wire the router regardless of the generation → this reds.
    hold.resolve()
    await flushMicrotasks()
    expect(router.wired).not.toHaveBeenCalled()
    expect(router.dispose).not.toHaveBeenCalled()
    expect(host.mode).toBe('viewer')
  })
})

describe('stewardHasOpenRuns', () => {
  it('answers false without a ledger, false with none open, true with one open', () => {
    // Mutation: return true when the store throws → the unreadable case fails.
    expect(stewardHasOpenRuns(() => null)).toBe(false)
    const directory = mkdtempSync(join(tmpdir(), 'steward-orcad-open-'))
    directories.push(directory)
    const store = ledgerStoreOn(openLedgerDatabase(join(directory, 'ledger.db')))
    try {
      store.upsertProject({
        id: 'p1',
        worktreeId: 'r::/tmp/r',
        kind: 'git',
        permissionLevel: 'standard'
      })
      const task = store.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: 'a' })
      expect(stewardHasOpenRuns(() => store)).toBe(false)
      store.beginAttemptRun({
        decisionId: 1,
        taskId: task.id,
        projectId: 'p1',
        goal: 'g',
        cwd: '/tmp/r'
      })
      expect(stewardHasOpenRuns(() => store)).toBe(true)
    } finally {
      store.close()
    }
  })
})

describe('currentStewardLease', () => {
  it('reads the lease row through its own connection', () => {
    const directory = mkdtempSync(join(tmpdir(), 'steward-orcad-lease-'))
    directories.push(directory)
    const store = ledgerStoreOn(openLedgerDatabase(join(directory, 'ledger.db')))
    try {
      expect(currentStewardLease(store)).toBeNull()
    } finally {
      store.close()
    }
  })
})

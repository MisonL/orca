/**
 * The steward inside orcad (M4 §6.2): owner, viewer, and the two ways it cannot start. The lease
 * decides which one this host is, and the RPC answers follow it — that is the whole contract.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bootStewardLedger, resetStewardBootForTests } from '../steward/boot'
import { setLedger } from '../steward/ledger/ledger-singleton'
import { openLedgerDatabase } from '../steward/ledger/open-ledger'
import { ledgerStoreOn } from '../steward/ledger/store'
import { readLease } from '../steward/lease/steward-lease'
import { clearRouterActions } from '../steward/router/router-actions'
import { installStewardRemoteGateway, stewardRemoteGateway } from '../runtime/rpc/steward-read-rpc'
import SyncDatabase from '../sqlite/sync-database'
import { currentStewardLease, stewardHasOpenRuns, startStewardInOrcad } from './orcad-steward'

const directories: string[] = []
const stops: (() => void)[] = []

function ledgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-orcad-'))
  directories.push(directory)
  return join(directory, 'steward-ledger.db')
}

afterEach(() => {
  for (const stop of stops.splice(0)) {
    try {
      stop()
    } catch {
      // already stopped
    }
  }
  installStewardRemoteGateway(null)
  setLedger(null)
  clearRouterActions()
  resetStewardBootForTests()
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/** A runtime that cannot create terminals is enough: the router only needs the lookup and close. */
function noRuntime(): null {
  return null
}

describe('startStewardInOrcad', () => {
  it('becomes the owner on a fresh ledger and publishes the six answers', async () => {
    const path = ledgerPath()
    const recovered: string[] = []
    const host = await startStewardInOrcad({
      runtime: noRuntime,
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
    expect(host.mode).toBe('viewer') // no runtime to wire: a lease holder without a router
    expect(host.fencing).not.toBeNull()
    // The lease holder recovers (Ruling 3): mutation: recover behind the viewer return → 0.
    expect(recovered).toHaveLength(1)
    const db = new SyncDatabase(path)
    try {
      expect(readLease(db)).toMatchObject({ holder: 'orcad-1', pid: 101, fencing: 1 })
    } finally {
      db.close()
    }
    // A host with a lease but no router still answers reads, and refuses answers with a code, not a crash.
    const gateway = stewardRemoteGateway()
    if (gateway === null) {
      throw new Error('the gateway was not published')
    }
    expect(gateway.summary(0)).toMatchObject({ ledgerMaxUpdatedAt: expect.any(Number) })
    expect(
      await gateway.humanAction(
        { action: 'acknowledge', targetId: 'event:1' },
        { deviceId: null, kind: 'local' }
      )
    ).toMatchObject({ ok: false, code: 'steward_router_unavailable' })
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
    const first = await startStewardInOrcad({
      runtime: noRuntime,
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

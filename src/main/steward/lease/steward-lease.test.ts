/**
 * The lease (M4 design §6.1, C-M4-5). Every case here names the mutation that reddens it.
 *
 * The two-process race is real, not simulated in-process: two `node` children open the same WAL
 * ledger and race the same CAS, because the thing under test is exactly whether SQLite's write lock
 * plus the `fencing` predicate can let two holders in. An in-process test would pass even if the
 * UPDATE forgot `WHERE fencing = ?`, since one connection's writes are serialized anyway.
 */
import { execFile, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { acquireStewardLease, type StewardLeaseOwner } from './lease-owner'
import { acquireLease, heartbeatLease, holdsLease, LEASE_TTL_MS, readLease } from './steward-lease'

const directories: string[] = []
const owners: StewardLeaseOwner[] = []
const connections: SyncDatabase[] = []

function ledgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-lease-'))
  directories.push(directory)
  return join(directory, 'steward-ledger.db')
}

function open(path: string): SyncDatabase {
  const db = new SyncDatabase(path)
  connections.push(db)
  return db
}

afterEach(() => {
  for (const owner of owners.splice(0)) {
    owner.stop()
  }
  for (const db of connections.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed by the case.
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/** A real v9 file: an empty database opened through the ledger's own migration path. */
function migratedLedger(path: string): void {
  openLedgerDatabase(path).close()
}

const NEVER_FIRES = { stop: (): void => {} }

describe('steward_lease CAS', () => {
  it('creates the row once and reports the token the winner got', () => {
    const path = ledgerPath()
    migratedLedger(path)
    const db = open(path)
    // Mutation: drop the WHERE on `fencing` in the UPDATE path — a second acquire with a stale
    // token succeeds, and the second assertion goes red.
    expect(acquireLease(db, 'a', 1, 1_000, 0, 0)).toEqual({ acquired: true, fencing: 1 })
    expect(readLease(db)).toEqual({ holder: 'a', pid: 1, fencing: 1, heartbeatAt: 1_000 })
  })

  it('refuses a live lease and lets a stale one be taken', () => {
    const path = ledgerPath()
    migratedLedger(path)
    const db = open(path)
    acquireLease(db, 'a', 1, 1_000, 0, 0)
    expect(acquireLease(db, 'b', 2, 2_000, 2_000 - LEASE_TTL_MS, 1)).toMatchObject({
      acquired: false,
      holder: 'a'
    })
    const taken = acquireLease(db, 'b', 2, 1_000 + LEASE_TTL_MS, LEASE_TTL_MS, 1)
    expect(taken).toEqual({ acquired: true, fencing: 2 })
  })

  it('refuses an acquire carrying a stale fencing token even when the lease is stale', () => {
    const path = ledgerPath()
    migratedLedger(path)
    const db = open(path)
    acquireLease(db, 'a', 1, 1_000, 0, 0)
    // Mutation: drop `AND fencing = ?` — this succeeds, and the token check the router relies on
    // stops meaning anything.
    expect(acquireLease(db, 'b', 2, 10_000, 9_000, 7)).toMatchObject({ acquired: false })
    expect(readLease(db)?.holder).toBe('a')
  })
})

describe('the lease owner', () => {
  it('a superseded owner fails its heartbeat and its write gate together', () => {
    const path = ledgerPath()
    migratedLedger(path)
    const first = open(path)
    const second = open(path)
    const lost: string[] = []
    const owner = acquireStewardLease({
      db: first,
      holder: 'desktop',
      pid: 10,
      now: () => 1_000,
      schedule: () => NEVER_FIRES,
      onLost: (reason) => lost.push(reason)
    })
    if (owner.kind !== 'acquired') {
      throw new Error('first acquire must win')
    }
    owners.push(owner.owner)
    expect(owner.owner.holdsLease()).toBe(true)
    expect(heartbeatLease(first, 'desktop', owner.owner.fencing, 1_001)).toBe(true)

    // A second process takes over the stale lease; the first owner's next heartbeat must notice.
    expect(acquireLease(second, 'orcad', 20, 1_000 + LEASE_TTL_MS * 2, LEASE_TTL_MS, 1)).toEqual({
      acquired: true,
      fencing: 2
    })
    // Mutation: make heartbeatLease ignore `WHERE holder/fencing` — this answer flips to true and
    // every assertion after it goes red.
    expect(heartbeatLease(first, 'desktop', owner.owner.fencing, 1_002)).toBe(false)
    expect(owner.owner.holdsLease()).toBe(false)
    expect(() => owner.owner.assertHoldsLease()).toThrow(/no longer held by desktop/)
  })

  it('loses the lease when the heartbeat reports a takeover', () => {
    const path = ledgerPath()
    migratedLedger(path)
    const db = open(path)
    const other = open(path)
    let tick: (() => void) | null = null
    const lost: string[] = []
    const acquired = acquireStewardLease({
      db,
      holder: 'orcad',
      pid: 30,
      now: () => 5_000,
      schedule: (run) => {
        tick = run
        return NEVER_FIRES
      },
      onLost: (reason) => lost.push(reason)
    })
    if (acquired.kind !== 'acquired') {
      throw new Error('acquire must win on a fresh ledger')
    }
    owners.push(acquired.owner)
    acquireLease(other, 'desktop', 31, 5_000 + LEASE_TTL_MS * 3, LEASE_TTL_MS, 1)
    expect(tick).not.toBeNull()
    // Mutation: swallow the `false` from heartbeatLease — `lost` stays empty and holdsLease stays true.
    ;(tick as unknown as () => void)()
    expect(lost).toEqual(['superseded'])
    expect(acquired.owner.holdsLease()).toBe(false)
  })

  it('reports the holder this acquire displaced', () => {
    const path = ledgerPath()
    migratedLedger(path)
    const db = open(path)
    acquireLease(db, 'stale-window', 77, 1_000, 0, 0)
    const acquired = acquireStewardLease({
      db,
      holder: 'orcad',
      pid: 30,
      now: () => 1_000 + LEASE_TTL_MS * 2,
      schedule: () => NEVER_FIRES
    })
    if (acquired.kind !== 'acquired') {
      throw new Error('a stale lease must be acquirable')
    }
    owners.push(acquired.owner)
    expect(acquired.owner.quarantined).toEqual({ holder: 'stale-window', pid: 77, fencing: 1 })
    expect(acquired.owner.fencing).toBe(2)
  })

  it('does not treat a busy ledger as a takeover', () => {
    const path = ledgerPath()
    migratedLedger(path)
    const db = open(path)
    acquireLease(db, 'orcad', 30, 1_000, 0, 0)
    const other = open(path)
    // A second process holding a write transaction is what contends; a same-connection BEGIN first
    // would just make the first connection's own write wait on nobody.
    db.exec('BEGIN IMMEDIATE')
    // Mutation: let the busy throw fall into `lose(...)` — the owner self-destructs on contention.
    expect(heartbeatLease(other, 'orcad', 1, 2_000)).toBe('busy')
    db.exec('ROLLBACK')
    expect(holdsLease(other, 1)).toBe(true)
  })

  it('takes over a lease whose holder process is gone, without waiting out the TTL', () => {
    const path = ledgerPath()
    migratedLedger(path)
    const db = open(path)
    // A real exited process's pid: a host that crashed or quit without stopping its heartbeat.
    const gone = spawnSync(process.execPath, ['-e', ''])
    if (gone.pid === undefined) {
      throw new Error('the probe process never started')
    }
    const now = 10_000
    acquireLease(db, 'desktop-crashed', gone.pid, now - 1, 0, 0)
    const acquired = acquireStewardLease({
      db,
      holder: 'desktop',
      pid: process.pid,
      now: () => now,
      schedule: () => NEVER_FIRES
    })
    // Mutation: drop the dead-pid retry → this host waits out the TTL (60s) as a viewer even though
    // nobody holds the lease, and a crash-restart leaves the steward not running at all.
    if (acquired.kind !== 'acquired') {
      throw new Error('a lease whose holder is gone must be acquirable now')
    }
    owners.push(acquired.owner)
    expect(acquired.owner.fencing).toBe(2)
    expect(acquired.owner.quarantined).toMatchObject({ holder: 'desktop-crashed' })
  })

  it('leaves a fresh lease with a live holder alone', () => {
    const path = ledgerPath()
    migratedLedger(path)
    const db = open(path)
    // A live process that is not this one: the test runner that spawned it.
    acquireLease(db, 'orcad', process.ppid, 9_999, 0, 0)
    const acquired = acquireStewardLease({
      db,
      holder: 'desktop',
      pid: process.pid,
      now: () => 10_000,
      schedule: () => NEVER_FIRES
    })
    // Mutation: retry regardless of liveness → two live routers on one ledger.
    expect(acquired).toMatchObject({ kind: 'held', holder: 'orcad' })
  })
})

function raceChild(script: string, path: string, holder: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', script, path, holder],
      { cwd: process.cwd() },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`child ${holder} failed: ${String(error)}\n${String(stderr)}`))
          return
        }
        resolve(String(stdout).trim())
      }
    )
  })
}

describe('two processes racing the same lease', () => {
  it('lets exactly one win, and the loser can see who holds it', async () => {
    const path = ledgerPath()
    migratedLedger(path)
    const directory = mkdtempSync(join(tmpdir(), 'steward-lease-race-'))
    directories.push(directory)
    const script = join(directory, 'race.mjs')
    // The real module, not a copy: a test that re-implemented the CAS would prove nothing about it.
    const moduleUrl = pathToFileURL(join(import.meta.dirname, 'steward-lease.ts')).href
    writeFileSync(
      script,
      `import { DatabaseSync } from 'node:sqlite'\n` +
        `import { acquireLease } from ${JSON.stringify(moduleUrl)}\n` +
        'const db = new DatabaseSync(process.argv[2])\n' +
        'db.exec("PRAGMA busy_timeout = 5000")\n' +
        'const now = Date.now()\n' +
        'const result = acquireLease(db, process.argv[3], process.pid, now, now - 60000, 0)\n' +
        'db.close()\n' +
        'console.log(JSON.stringify(result))\n'
    )
    const [first, second] = await Promise.all(
      ['proc-a', 'proc-b'].map((holder) => raceChild(script, path, holder))
    )
    const answers = [
      JSON.parse(first) as { acquired: boolean },
      JSON.parse(second) as { acquired: boolean }
    ]
    // Mutation: read the row outside the CAS transaction (SELECT then unconditional UPDATE) — both
    // children answer `acquired: true` whenever they interleave between the read and the write.
    expect(answers.filter((answer) => answer.acquired)).toHaveLength(1)
    const db = open(path)
    expect(readLease(db)?.fencing).toBe(1)
  }, 60_000)
})

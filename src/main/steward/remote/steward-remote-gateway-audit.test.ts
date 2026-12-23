/**
 * §8.2's audit for the global controls (M4 C-M4-23): a pause or resume arriving over
 * `steward.control` must leave a persisted who/what/why. It used to be a console line, which died
 * with the process — after a restart nobody could say who paused the fleet or why — and the trail
 * must accumulate per action instead of keeping only the last one.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { ledgerStoreOn, type LedgerStore } from '../ledger/store'
import { remoteRefFor } from '../ledger/store-remote-refs'
import type { StewardLeaseOwner } from '../lease/lease-owner'
import { createStewardRemoteGateway } from './steward-remote-gateway'

const CALLER = { kind: 'paired-device', deviceId: 'device-1' } as const

/** A lease this host holds: the gateway refuses every write without one (viewer hosts). */
const HELD_LEASE: StewardLeaseOwner = {
  holder: 'test-holder',
  fencing: 1,
  holdsLease: () => true,
  assertHoldsLease: () => undefined,
  quarantined: null,
  stop: () => undefined
}

type OpenStore = { ledger: LedgerStore; db: ReturnType<typeof openLedgerDatabase> }

const directories: string[] = []
const stores: LedgerStore[] = []

function store(): OpenStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-gateway-audit-'))
  directories.push(directory)
  const db = openLedgerDatabase(join(directory, 'ledger.db'))
  const ledger = ledgerStoreOn(db)
  stores.push(ledger)
  return { ledger, db }
}

afterEach(() => {
  for (const opened of stores.splice(0)) {
    try {
      opened.close()
    } catch {
      // already closed
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('the global control audit', () => {
  it('persists who/what/why for pause and resume, one row per action', () => {
    const { ledger, db } = store()
    const gateway = createStewardRemoteGateway({
      store: ledger,
      router: null,
      lease: HELD_LEASE,
      now: () => 5_000
    })
    expect(gateway.control({ action: 'pause-global', until: 65_000 }, CALLER)).toEqual({ ok: true })
    expect(gateway.control({ action: 'resume-global' }, CALLER)).toEqual({ ok: true })
    const rows = db
      .prepare('SELECT what, why, who, at FROM steward_control_audit ORDER BY id')
      .all()
    // Mutation: revert to the console.info-only audit → the table stays empty and a restart
    // erases who paused the fleet; keeping only the last row → the pause's row is overwritten.
    expect(rows.map((row) => [row.what, row.why, row.who, row.at])).toEqual([
      ['pause-global until 65000', 'paused by a person', 'device-1', 5_000],
      ['resume-global', 'resumed by a person', 'device-1', 5_000]
    ])
  })

  it('names a caller without a device id by its kind', () => {
    const { ledger, db } = store()
    const gateway = createStewardRemoteGateway({
      store: ledger,
      router: null,
      lease: HELD_LEASE,
      now: () => 7_000
    })
    expect(
      gateway.control({ action: 'pause-global', until: 9_000 }, { kind: 'local', deviceId: null })
    ).toEqual({ ok: true })
    const rows = db.prepare('SELECT who, at FROM steward_control_audit').all()
    expect(rows.map((row) => [row.who, row.at])).toEqual([['local', 7_000]])
  })

  it('leaves a note a person can read for a per-project control action', () => {
    const { ledger, db } = store()
    ledger.upsertProject({
      id: 'p7',
      kind: 'git',
      worktreeId: '/w',
      permissionLevel: 'standard'
    })
    const ref = remoteRefFor(db, 'project', 'p7', 1)
    const gateway = createStewardRemoteGateway({
      store: ledger,
      router: null,
      lease: HELD_LEASE,
      now: () => 9_000
    })
    expect(
      gateway.control({ action: 'pause-project', projectRef: ref, until: 12_000 }, CALLER)
    ).toEqual({ ok: true })
    // The timeline renders a note from `payload.text` and shows the raw JSON without it, so an audit
    // row that carries only machine keys is one nobody reads — and an unread audit row is the exact
    // failure §8.2 was written against.
    const notes = db.prepare("SELECT payload FROM steward_project_events WHERE kind = 'note'").all()
    expect(notes).toHaveLength(1)
    const payload = String(notes[0]?.payload ?? '')
    expect(payload.includes('"text":"')).toBe(true)
    expect(payload).toContain('device-1')
    expect(gateway.control({ action: 'resume-project', projectRef: ref }, CALLER)).toEqual({
      ok: true
    })
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM steward_project_events WHERE kind = 'note'").get()
    ).toEqual({ n: 2 })
  })
})

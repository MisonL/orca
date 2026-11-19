/**
 * v10's own contract (M4 §5.4): one additive table, and every file that predates it reaches it.
 *
 * The case that matters is the one this branch already produced on disk: builds stamped files at v9
 * before the schedule table existed, and `inspectLedger` reports a stamped file that lacks one of its
 * own tables as unreadable. So a v9 file must (a) open, (b) gain `steward_schedules`, and (c) keep
 * every row it had.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { openLedger, type LedgerStore } from './store'
import { createV8Ledger } from './store-schema-v8-fixture.test-support'

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function raw<T>(path: string, read: (db: SyncDatabase) => T): T {
  const db = new SyncDatabase(path)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/**
 * A file indistinguishable from what this branch's earlier builds wrote: the v8 fixture carried all
 * the way to the current shape, then stamped down to v9 with the one v10 table removed. The shape is
 * exactly v9's — v9 and v10 differ by that table alone — and doing it this way keeps the fixture in
 * step with the real v9 object set instead of hand-copying a second literal DDL.
 */
function createV9Ledger(path: string): void {
  openLedger(path).close()
  raw(path, (db) => {
    db.exec('DROP TABLE steward_schedules')
    db.exec('PRAGMA user_version = 9')
  })
}

describe('schema v10', () => {
  it('opens a v9 file by upgrading it, and keeps every row it held', () => {
    const directory = mkdtempSync(join(tmpdir(), 'steward-v10-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'ledger.db')
    createV8Ledger(path)
    createV9Ledger(path)
    const before = raw(path, (db) => ({
      projects: Number(db.prepare('SELECT COUNT(*) AS n FROM steward_projects').get()?.n),
      runs: Number(db.prepare('SELECT COUNT(*) AS n FROM steward_runs').get()?.n)
    }))
    // The v8 fixture's run is `running`, which is not drained; the drain point is v9→v10's business
    // only through `runLedgerMigration`, and `openLedger` is the owner path that migrates in place.
    const store = openLedger(path)
    openStores.push(store)

    // Mutation: fold the table into the v9 DDL instead of adding a v10 step → a stamped-9 file is
    // reported unreadable (`ledger is stamped v9 but lacks steward_schedules`) and never opens.
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    const after = raw(path, (db) => ({
      projects: Number(db.prepare('SELECT COUNT(*) AS n FROM steward_projects').get()?.n),
      runs: Number(db.prepare('SELECT COUNT(*) AS n FROM steward_runs').get()?.n),
      schedules: Number(db.prepare('SELECT COUNT(*) AS n FROM steward_schedules').get()?.n)
    }))
    expect(after).toEqual({ ...before, schedules: 0 })
  })

  it('creates the schedule table with exactly the columns the store writes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'steward-v10-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'ledger.db')
    const store = openLedger(path)
    openStores.push(store)
    const columns = raw(path, (db) =>
      db
        .prepare('PRAGMA table_info(steward_schedules)')
        .all()
        .map((row) => String(row.name))
    )
    // Spelled out literally: a column renamed together with its DDL must not keep this green.
    expect(columns).toEqual([
      'id',
      'projectId',
      'rrule',
      'text',
      'parserVersion',
      'enabled',
      'nextAt',
      'materializedUntil',
      'semanticsPinned',
      'createdAt'
    ])
  })
})

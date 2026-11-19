/**
 * `orca steward migrate` on real files (M4 design §6.3): the whole transition, end to end —
 * a v8 ledger is refused while a run is in flight, migrated once it drains, keeps every row, and
 * leaves the marker gone; a v9 ledger is a no-op; a newer ledger is refused.
 *
 * Each acceptance names the mutation that turns it red.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../main/sqlite/sync-database'
import { migrateLedgerNow } from './steward-migrate'
import { LEDGER_SCHEMA_VERSION } from '../../main/steward/ledger/schema'
import { transitionMarkerPath } from '../../main/steward/ledger/ledger-transition'
import { createV8Ledger } from '../../main/steward/ledger/store-schema-v8-fixture.test-support'

const temporaryDirectories: string[] = []

function temporaryLedgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-migrate-'))
  temporaryDirectories.push(directory)
  return join(directory, 'steward-ledger.db')
}

function raw<T>(path: string, read: (db: SyncDatabase) => T): T {
  const db = new SyncDatabase(path)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

const userVersion = (path: string): number =>
  raw(path, (db) => Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0))

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('migrateLedgerNow', () => {
  it('refuses a v8 ledger whose run is still in flight, and changes nothing', () => {
    // Mutation: let `runLedgerMigration` skip the drain check — the file is stamped v9 and the
    // "changes nothing" assertions fail.
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const result = migrateLedgerNow(path, 1_700_000_000_000)
    expect(result).toMatchObject({ kind: 'drained-false' })
    expect(userVersion(path)).toBe(8)
    // The marker a refused attempt raised must not outlive it: a stale marker makes every later
    // verifier report `evidence: missing` for ever. Mutation: leave it up on the not-drained path.
    expect(existsSync(transitionMarkerPath(path))).toBe(false)
  })

  it('migrates once drained: every row kept, marker gone, migration-done recorded', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    raw(path, (db) => db.prepare("UPDATE steward_runs SET state = 'finished'").run())
    const result = migrateLedgerNow(path, 1_700_000_000_000)
    expect(result).toEqual({ kind: 'migrated', from: 8, to: LEDGER_SCHEMA_VERSION })
    expect(userVersion(path)).toBe(LEDGER_SCHEMA_VERSION)
    expect(existsSync(transitionMarkerPath(path))).toBe(false)
    const kept = raw(path, (db) => ({
      runs: Number(db.prepare('SELECT COUNT(*) AS n FROM steward_runs').get()?.n),
      tasks: Number(db.prepare('SELECT COUNT(*) AS n FROM steward_tasks').get()?.n),
      events: Number(db.prepare('SELECT COUNT(*) AS n FROM steward_events').get()?.n),
      outcomes: Number(db.prepare('SELECT COUNT(*) AS n FROM steward_run_outcomes').get()?.n)
    }))
    expect(kept).toEqual({ runs: 1, tasks: 1, events: 1, outcomes: 1 })
    const done = raw(path, (db) =>
      db
        .prepare(
          "SELECT payload FROM steward_project_events WHERE dedupeKey LIKE 'migration-done:%'"
        )
        .get()
    )
    expect(JSON.parse(String(done?.payload))).toMatchObject({
      fromVersion: 8,
      toVersion: LEDGER_SCHEMA_VERSION
    })
  })

  it('a second run is a no-op reporting the current version', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    raw(path, (db) => db.prepare("UPDATE steward_runs SET state = 'finished'").run())
    migrateLedgerNow(path, 1)
    expect(migrateLedgerNow(path, 2)).toEqual({ kind: 'steady', version: LEDGER_SCHEMA_VERSION })
  })

  it('refuses a ledger from a newer build instead of downgrading it', () => {
    // Mutation: treat any non-current version as migratable — the stamp would be written back to 9
    // and this assertion fails.
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    raw(path, (db) => db.exec(`PRAGMA user_version = ${String(LEDGER_SCHEMA_VERSION + 1)}`))
    expect(migrateLedgerNow(path, 1)).toEqual({
      kind: 'too-new',
      version: LEDGER_SCHEMA_VERSION + 1
    })
    expect(userVersion(path)).toBe(LEDGER_SCHEMA_VERSION + 1)
  })

  it('a missing ledger is reported, and not created', () => {
    const path = temporaryLedgerPath()
    expect(migrateLedgerNow(path, 1)).toEqual({ kind: 'missing' })
    expect(existsSync(path)).toBe(false)
  })
})

/**
 * §6.3 acceptance ②'s core, over real files (M4 design C-M4-19): the worker's `verify` was opened
 * before the upgrade landed and writes its `command` event *after* it. Three states are possible when
 * that late write arrives, and each must end with either the event or a visible `evidence: missing`:
 *
 * 1. the owner tried to migrate while the run was still in flight → the drain point refuses, the
 *    marker is cleared, and the late write lands on the still-v8 file;
 * 2. the run ended first → the migration runs, every v8 row survives byte-for-byte, and the late
 *    write lands on the v9 file;
 * 3. the write lands inside the migration's window → it reports `migration-in-progress` and writes
 *    nothing, which the CLI turns into `evidence: missing`.
 *
 * A mutation to watch for: making `appendCommandEvidence` open through the owner's `openLedger`
 * (which requires v9) turns case 1 into a thrown error and loses the evidence.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { appendCommandEvidence } from './command-evidence'
import { raiseTransitionMarker, readTransitionMarker } from './ledger-transition'
import { runLedgerMigration } from './run-migration'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { createV8Ledger } from './store-schema-v8-fixture.test-support'

const temporaryDirectories: string[] = []

function temporaryLedgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-upgrade-verify-'))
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

const tableExists = (path: string, table: string): boolean =>
  raw(
    path,
    (db) =>
      db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(
        table
      ) !== undefined
  )

/** The columns a file had before the migration: v9 is additive, so "unchanged" means these. */
function columnsOf(path: string, table: string): string[] {
  return raw(path, (db) =>
    db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name))
  )
}

/** Every row in those columns, as text, so "the migration changed nothing" is a comparison, not a reading. */
function rowsOf(path: string, table: string, columns: readonly string[]): string {
  return raw(path, (db) =>
    JSON.stringify(
      db
        .prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY rowid`)
        .all()
        .map((row) => ({ ...row }))
    )
  )
}

const V8_TABLES = [
  'steward_projects',
  'steward_tasks',
  'steward_runs',
  'steward_events',
  'steward_project_events',
  'steward_decisions',
  'steward_router_overrides',
  'steward_run_outcomes'
] as const

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('a verify that spans the upgrade attempt', () => {
  it('writes its evidence onto the v8 file when the migration refuses a run still in flight', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const columns = Object.fromEntries(V8_TABLES.map((table) => [table, columnsOf(path, table)]))
    const before = Object.fromEntries(
      V8_TABLES.map((table) => [table, rowsOf(path, table, columns[table]!)])
    )
    const eventsBefore = raw(path, (db) =>
      Number(db.prepare('SELECT COUNT(*) AS n FROM steward_events').get()?.n ?? 0)
    )

    expect(runLedgerMigration(path)).toMatchObject({ kind: 'not-drained' })
    expect(userVersion(path)).toBe(8)
    expect(readTransitionMarker(path)).toBeNull()

    expect(appendCommandEvidence(path, 'run1', { command: 'sleep 180', exitCode: 0 })).toEqual({
      written: true
    })

    // The write is the v8 shape: no v9 table appeared, and nothing but the new event row changed.
    expect(userVersion(path)).toBe(8)
    expect(tableExists(path, 'steward_lease')).toBe(false)
    for (const table of ['steward_projects', 'steward_tasks', 'steward_decisions'] as const) {
      expect(rowsOf(path, table, columns[table]!)).toBe(before[table])
    }
    expect(rowsOf(path, 'steward_runs', columns.steward_runs!)).toBe(before.steward_runs)
    expect(
      raw(path, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM steward_events').get()?.n ?? 0))
    ).toBe(eventsBefore + 1)
    expect(
      raw(path, (db) =>
        db.prepare("SELECT payload FROM steward_events WHERE runId = 'run1' AND kind = 'command'").get()
      )
    ).toMatchObject({ payload: '{"command":"sleep 180","exitCode":0}' })
  })

  it('migrates once the run ends, keeps every v8 row, and records migration-done', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const columns = Object.fromEntries(V8_TABLES.map((table) => [table, columnsOf(path, table)]))
    const before = Object.fromEntries(
      V8_TABLES.map((table) => [table, rowsOf(path, table, columns[table]!)])
    )
    expect(appendCommandEvidence(path, 'run1', { command: 'sleep 180', exitCode: 0 })).toEqual({
      written: true
    })

    raw(path, (db) => db.prepare("UPDATE steward_runs SET state = 'finished' WHERE id = 'run1'").run())
    expect(runLedgerMigration(path)).toEqual({
      kind: 'migrated',
      from: 8,
      to: LEDGER_SCHEMA_VERSION
    })

    expect(userVersion(path)).toBe(LEDGER_SCHEMA_VERSION)
    expect(tableExists(path, 'steward_lease')).toBe(true)
    // The rows the v8 file held are still there, unchanged except the one field drained on purpose.
    for (const table of ['steward_projects', 'steward_tasks', 'steward_decisions'] as const) {
      expect(rowsOf(path, table, columns[table]!)).toBe(before[table])
    }
    expect(rowsOf(path, 'steward_runs', columns.steward_runs!)).not.toBe(before.steward_runs)
    expect(
      raw(path, (db) => db.prepare("SELECT state FROM steward_runs WHERE id = 'run1'").get())
    ).toEqual({ state: 'finished' })
    expect(
      raw(path, (db) =>
        db
          .prepare("SELECT COUNT(*) AS n FROM steward_project_events WHERE dedupeKey LIKE 'migration-done:%'")
          .get()
      )
    ).toEqual({ n: 1 })

    // And the same late writer keeps working after the upgrade.
    expect(appendCommandEvidence(path, 'run1', { command: 'pwd', exitCode: 0 })).toEqual({
      written: true
    })
    expect(
      raw(path, (db) =>
        db.prepare("SELECT COUNT(*) AS n FROM steward_events WHERE runId = 'run1' AND kind = 'command'").get()
      )
    ).toEqual({ n: 2 })
  })

  it('reports missing instead of writing into the migration window', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const eventsBefore = raw(path, (db) =>
      Number(db.prepare('SELECT COUNT(*) AS n FROM steward_events').get()?.n ?? 0)
    )
    raiseTransitionMarker(path, 10)

    expect(appendCommandEvidence(path, 'run1', { command: 'ls', exitCode: 0 })).toEqual({
      written: false,
      reason: 'migration-in-progress'
    })
    expect(
      raw(path, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM steward_events').get()?.n ?? 0))
    ).toBe(eventsBefore)
    expect(userVersion(path)).toBe(8)
  })
})

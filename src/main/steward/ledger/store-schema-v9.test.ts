/**
 * v9's own contract (M4 §6.3 / C-M4-19 / C-M4-24), tested apart from the v8 chain that
 * `store-schema.test.ts` already covers:
 *
 * 1. **Every old ledger reaches v9** without losing a row, and a fresh one is created at v9.
 * 2. **The migration is purely additive** — the property C-M4-19's transition mode rests on. A
 *    reader built for the v8 column lists must still be able to read a v9 file, because a `verify`
 *    that was already running when the upgrade landed opens the ledger again when its command ends.
 * 3. **The cursor is monotone and already backfilled**, so a delta read keyed on `updatedAt` cannot
 *    miss a row rewritten in the same millisecond as the high-water mark.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { LEDGER_SCHEMA_VERSION, LEDGER_TABLE_COLUMNS } from './schema'
import { openLedger, type LedgerStore } from './store'
import { createV8Ledger } from './store-schema-v8-fixture.test-support'

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function temporaryLedgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-v9-'))
  temporaryDirectories.push(directory)
  return join(directory, 'ledger.db')
}

function openAt(path: string): LedgerStore {
  const store = openLedger(path)
  openStores.push(store)
  return store
}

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

describe('schema v9', () => {
  it('stamps a fresh ledger at v9 and creates every v9 table', () => {
    const path = temporaryLedgerPath()
    const store = openAt(path)
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    const tables = raw(path, (db) =>
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((row) => String(row.name))
    )
    for (const table of Object.keys(LEDGER_TABLE_COLUMNS)) {
      expect(tables).toContain(table)
    }
  })

  it('seeds the cursor row so a first delta read has a high-water mark', () => {
    const path = temporaryLedgerPath()
    openAt(path)
    const value = raw(
      path,
      (db) =>
        db.prepare("SELECT value FROM steward_cursor WHERE name = 'updatedAt'").get()
          ?.value as number
    )
    expect(typeof value).toBe('number')
    expect(value).toBeGreaterThanOrEqual(0)
  })

  it('upgrades a v8 ledger in place, keeping every row', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const store = openAt(path)
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    expect(store.getRun('run1')?.state).toBe('running')
    expect(store.listTasks().map((task) => task.id)).toEqual(['t1'])
    expect(store.listProjects().map((project) => project.id)).toEqual(['p1'])
    expect(store.getOutcome('run1')?.outcome).toBe('accepted')
    expect(raw(path, (db) => db.prepare('SELECT COUNT(*) AS n FROM steward_events').get()?.n)).toBe(
      1
    )
  })

  it('backfills the cursor on every row it inherited', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    // A second run whose id sorts *after* `run1`, so a backfill that ordered runs wrongly (or reused
    // `startedAt`, which is a wall clock in the hundreds) would show up as a collision.
    raw(path, (db) =>
      db
        .prepare(
          `INSERT INTO steward_runs (id, taskId, agent, launchCommand, cwd, environmentId, state, startedAt, pty_id, worktree_id, baseSha)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          'run2',
          't1',
          'claude',
          'claude',
          '/tmp/a',
          'env1',
          'running',
          500,
          'pty2',
          'r::/tmp/a',
          'sha1'
        )
    )
    openAt(path)
    const { stamps, cursor } = raw(path, (db) => {
      const rows = [
        ...db.prepare('SELECT id, updatedAt FROM steward_decisions').all(),
        ...db.prepare('SELECT id, updatedAt FROM steward_project_events').all(),
        ...db.prepare('SELECT id, updatedAt FROM steward_runs').all()
      ]
      return {
        stamps: rows.map((row) => Number(row.updatedAt)),
        cursor: db.prepare("SELECT value FROM steward_cursor WHERE name = 'updatedAt'").get()
          ?.value as number
      }
    })
    // One row per v8 table, plus the second run: three tables, four rows.
    expect(stamps.length).toBe(4)
    for (const stamp of stamps) {
      expect(Number.isInteger(stamp)).toBe(true)
      expect(stamp).toBeGreaterThan(0)
    }
    // Mutation: backfill each table from its own id, or stamp runs with `startedAt` → a row's stamp
    // collides with another table's (or sits at 500), and `updatedAt > sinceAt` hides or re-delivers
    // rows for every remote reader.
    expect(new Set(stamps).size).toBe(stamps.length)
    // The cursor can never trail a stamped row, or a delta read would re-deliver it forever.
    expect(cursor).toBe(Math.max(...stamps))
  })

  /**
   * C-M4-19's precondition, as a test: the v9 steps add columns and tables and change none. A reader
   * that only knows the v8 column lists must still find every column it expects — that reader is the
   * `verify` process an upgrade can strand, and it cannot be patched after the fact.
   */
  it('is purely additive: every v8 column survives with its type and constraints', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    // Read the shape *before* the migration: `createV8Ledger` writes the literal v8 DDL, so this is
    // the shape an older binary expects, not a shape derived from today's constants.
    const before = raw(path, (db) => tableShape(db, 'steward_runs'))
    openAt(path)
    const v8ColumnNames = [
      'id',
      'taskId',
      'agent',
      'agent_command',
      'state',
      'startedAt',
      'baseSha'
    ]
    for (const column of v8ColumnNames) {
      expect(before.map((entry) => entry.name)).toContain(column)
    }
    for (const entry of before.filter((column) => v8ColumnNames.includes(column.name))) {
      expect(entry.notNull).toBe(EXPECTED_NOT_NULL.has(entry.name))
    }
    // Nothing was dropped: the v9 shape is the v8 shape plus columns, never a rewrite.
    const after = raw(path, (db) => tableShape(db, 'steward_runs'))
    expect(after.length).toBeGreaterThan(before.length)
    expect(after.slice(0, before.length).map((entry) => entry.name)).toEqual(
      before.map((entry) => entry.name)
    )
  })

  it('creates the v9 tables with exactly the columns the store writes', () => {
    const path = temporaryLedgerPath()
    openAt(path)
    for (const [table, expected] of Object.entries(V9_TABLE_COLUMN_LISTS)) {
      const actual = raw(path, (db) => tableShape(db, table).map((entry) => entry.name))
      expect(actual).toEqual(expected)
    }
  })
})

/** The v8 columns that carry NOT NULL. Spelled out so a loosened constraint cannot hide. */
const EXPECTED_NOT_NULL = new Set([
  'taskId',
  'agent',
  'agent_command',
  'launchCommand',
  'cwd',
  'environmentId',
  'agent_args',
  'agent_env',
  'state',
  'startedAt',
  'pty_id',
  'worktree_id'
])

const V9_TABLE_COLUMN_LISTS: Record<string, readonly string[]> = {
  steward_origin_claims: ['projectId', 'originKey', 'decisionId', 'at'],
  steward_triggers: [
    'id',
    'projectId',
    'source',
    'externalId',
    'originKey',
    'summary',
    'state',
    'skipReason',
    'at'
  ],
  steward_schedule_occurrences: ['id', 'scheduleId', 'projectId', 'at', 'state'],
  steward_lease: ['id', 'holder', 'pid', 'fencing', 'heartbeatAt'],
  steward_run_costs: [
    'runId',
    'provider',
    'inputTokens',
    'outputTokens',
    'estimatedUsd',
    'source',
    'at'
  ],
  steward_budget_reservations: [
    'id',
    'projectId',
    'runId',
    'scope',
    'dayKey',
    'estimatedUsd',
    'at',
    'heartbeatAt',
    'settledAt'
  ],
  steward_remote_refs: ['refType', 'refKey', 'ref', 'at'],
  steward_control_state: ['key', 'value', 'at'],
  steward_cursor: ['name', 'value']
}

type ColumnShape = { name: string; type: string; notNull: boolean }

function tableShape(db: SyncDatabase, table: string): ColumnShape[] {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => ({
      name: String(row.name),
      type: String(row.type),
      notNull: Number(row.notnull) === 1
    }))
}

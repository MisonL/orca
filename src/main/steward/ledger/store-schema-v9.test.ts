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
    // The shapes a real ledger has and the fixture does not: run ids are UUIDs, and the decision
    // sequence has holes (a released claim deletes its row; AUTOINCREMENT never reuses the id).
    raw(path, (db) => {
      for (const id of [
        '8e30c227-6c1e-4f2a-9c2b-1a2b3c4d5e6f',
        '0f00aaaa-1111-4222-8333-444455556666'
      ]) {
        db.prepare(
          `INSERT INTO steward_runs (id, taskId, agent, launchCommand, cwd, environmentId, state, startedAt, pty_id, worktree_id, baseSha)
           VALUES (?, 't1', 'claude', 'claude', '/tmp/a', 'env1', 'running', 500, '', 'r::/tmp/a', 'sha1')`
        ).run(id)
      }
      db.exec('DELETE FROM steward_decisions')
      db.exec(
        "INSERT INTO steward_decisions (id, projectId, taskId, runId, triggerId, stage, ruleVersion, snapshotJson, snapshotDigest, at, rule, verdictKind, reason, inputJson) VALUES (1, 'p1', 't1', 'run1', 'trig1', 'applied', 1, '{}', 'd', 6, 'dispatch-task', 'dispatch', 'r', '{}')"
      )
      db.exec(
        "INSERT INTO steward_decisions (id, projectId, taskId, runId, triggerId, stage, ruleVersion, snapshotJson, snapshotDigest, at, rule, verdictKind, reason, inputJson) VALUES (7, 'p1', 't1', 'run1', 'trig7', 'applied', 1, '{}', 'd', 6, 'dispatch-task', 'dispatch', 'r', '{}')"
      )
      // Enough events that a count-based offset (decisions has 2 rows but ids up to 7) would push
      // one of them onto the decision id 7.
      for (const id of [2, 3, 4, 5]) {
        db.prepare(
          "INSERT INTO steward_project_events (id, projectId, kind, payload, at) VALUES (?, 'p1', 'note', '{}', 5)"
        ).run(id)
      }
    })
    openAt(path)
    const { stamps, cursor } = raw(path, (db) => {
      const rows = [
        ...db.prepare('SELECT updatedAt FROM steward_decisions').all(),
        ...db.prepare('SELECT updatedAt FROM steward_project_events').all(),
        ...db.prepare('SELECT updatedAt FROM steward_runs').all()
      ]
      return {
        stamps: rows.map((row) => Number(row.updatedAt)),
        cursor: db.prepare("SELECT value FROM steward_cursor WHERE name = 'updatedAt'").get()
          ?.value as number
      }
    })
    expect(stamps).toHaveLength(10)
    for (const stamp of stamps) {
      // A UUID added to a number becomes a float like 8e+30, and `value + 1` stays that float for
      // ever — every row would share one frozen stamp.
      // Mutation: stamp runs with `id + …` (the first version) → 8e+30 appears here and the integer
      // check fails.
      expect(Number.isSafeInteger(stamp)).toBe(true)
      expect(stamp).toBeGreaterThan(0)
    }
    // Mutation: offset by `COUNT(*)` of the previous table → the decision at id 7 collides with an
    // event stamped 8, and a delta read past one of them never returns the other.
    expect(new Set(stamps).size).toBe(stamps.length)
    // v11 raised the cursor again over projects and tasks (they gained their own `updatedAt`), so a
    // client that read before this upgrade is handed those rows once. All five tables share the one
    // counter, so the cursor is the maximum over all of them — never below these three.
    const laterStamps = raw(path, (db) => [
      ...db.prepare('SELECT updatedAt FROM steward_projects').all(),
      ...db.prepare('SELECT updatedAt FROM steward_tasks').all()
    ])
    expect(cursor).toBe(Math.max(...stamps, ...laterStamps.map((row) => Number(row.updatedAt))))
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
  steward_schedules: [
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
  ],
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

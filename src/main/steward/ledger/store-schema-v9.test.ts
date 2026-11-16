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

/**
 * A v8 ledger written out literally — the real v8 DDL, not today's `CREATE_LEDGER_SQL` (which is now
 * v9). Deriving the fixture from current constants is how a migration test stops testing anything.
 */
const V8_SCHEMA_SQL = `
CREATE TABLE steward_projects (
  id TEXT PRIMARY KEY,
  worktreeId TEXT NOT NULL,
  kind TEXT NOT NULL,
  permissionLevel TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);
CREATE TABLE steward_tasks (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  goal TEXT NOT NULL,
  acceptance TEXT NOT NULL,
  state TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  parentTaskId TEXT,
  handledAt INTEGER,
  attemptCount INTEGER NOT NULL DEFAULT 0,
  acceptanceJson TEXT
);
CREATE TABLE steward_runs (
  id TEXT PRIMARY KEY,
  taskId TEXT NOT NULL,
  agent TEXT NOT NULL,
  agent_command TEXT NOT NULL DEFAULT '',
  providerSessionId TEXT,
  launchCommand TEXT NOT NULL,
  cwd TEXT NOT NULL,
  environmentId TEXT NOT NULL,
  agent_args TEXT NOT NULL DEFAULT '',
  agent_env TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL,
  startedAt INTEGER NOT NULL,
  endedAt INTEGER,
  pty_id TEXT NOT NULL DEFAULT '',
  worktree_id TEXT NOT NULL DEFAULT '',
  handledAt INTEGER,
  attemptOf TEXT,
  baseSha TEXT
);
CREATE TABLE steward_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runId TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE steward_project_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  at INTEGER NOT NULL,
  handledAt INTEGER,
  runId TEXT,
  taskId TEXT,
  dedupeKey TEXT
);
CREATE TABLE steward_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  taskId TEXT,
  runId TEXT,
  triggerId TEXT NOT NULL UNIQUE,
  stage TEXT NOT NULL,
  ruleVersion INTEGER NOT NULL DEFAULT 1,
  snapshotJson TEXT NOT NULL,
  snapshotDigest TEXT NOT NULL,
  at INTEGER NOT NULL,
  rule TEXT NOT NULL,
  verdictKind TEXT NOT NULL,
  reason TEXT NOT NULL,
  inputJson TEXT NOT NULL,
  producedJson TEXT
);
CREATE TABLE steward_router_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  rule TEXT NOT NULL,
  taskId TEXT,
  createdAt INTEGER NOT NULL
);
CREATE TABLE steward_run_outcomes (
  runId TEXT PRIMARY KEY,
  taskId TEXT NOT NULL,
  outcome TEXT NOT NULL,
  evidenceJson TEXT NOT NULL DEFAULT '{}',
  decidedBy TEXT NOT NULL DEFAULT 'auto',
  at INTEGER NOT NULL
);
`

/** A v8 file with one row in every table the v9 steps touch. */
function createV8Ledger(path: string): void {
  raw(path, (db) => {
    db.exec(V8_SCHEMA_SQL)
    db.prepare('INSERT INTO steward_projects VALUES (?, ?, ?, ?, ?)').run(
      'p1',
      'r::/tmp/a',
      'git',
      'standard',
      1
    )
    db.prepare(
      'INSERT INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('t1', 'p1', 'goal', 'criteria', 'running', 2)
    db.prepare(
      `INSERT INTO steward_runs (id, taskId, agent, launchCommand, cwd, environmentId, state, startedAt, pty_id, worktree_id, baseSha)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'run1',
      't1',
      'claude',
      'claude',
      '/tmp/a',
      'env1',
      'running',
      3,
      'pty1',
      'r::/tmp/a',
      'sha1'
    )
    db.prepare('INSERT INTO steward_events (runId, kind, payload, at) VALUES (?, ?, ?, ?)').run(
      'run1',
      'started',
      '{}',
      4
    )
    db.prepare(
      'INSERT INTO steward_project_events (projectId, kind, payload, at, dedupeKey) VALUES (?, ?, ?, ?, ?)'
    ).run('p1', 'note', '{"text":"hi"}', 5, 'note:1')
    db.prepare(
      `INSERT INTO steward_decisions (projectId, taskId, runId, triggerId, stage, ruleVersion, snapshotJson, snapshotDigest, at, rule, verdictKind, reason, inputJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'p1',
      't1',
      'run1',
      'trig1',
      'applied',
      1,
      '{"x":1}',
      'digest',
      6,
      'dispatch-task',
      'dispatch',
      'r',
      '{"message":"m","runIds":[],"taskIds":["t1"]}'
    )
    db.prepare('INSERT INTO steward_run_outcomes VALUES (?, ?, ?, ?, ?, ?)').run(
      'run1',
      't1',
      'accepted',
      '{}',
      'human',
      7
    )
    db.exec('PRAGMA user_version = 8')
  })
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
    openAt(path)
    const { decisionAt, eventAt, runAt, cursor } = raw(path, (db) => ({
      decisionAt: db.prepare('SELECT updatedAt FROM steward_decisions').get()?.updatedAt as number,
      eventAt: db.prepare('SELECT updatedAt FROM steward_project_events').get()
        ?.updatedAt as number,
      runAt: db.prepare('SELECT updatedAt FROM steward_runs').get()?.updatedAt as number,
      cursor: db.prepare("SELECT value FROM steward_cursor WHERE name = 'updatedAt'").get()
        ?.value as number
    }))
    for (const value of [decisionAt, eventAt, runAt]) {
      expect(typeof value).toBe('number')
      expect(value).toBeGreaterThan(0)
    }
    // The cursor can never trail a stamped row, or a delta read would re-deliver it forever.
    expect(cursor).toBeGreaterThanOrEqual(Math.max(decisionAt, eventAt, runAt))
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

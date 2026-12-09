import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { LEDGER_SCHEMA_VERSION as CURRENT_SCHEMA_VERSION } from './schema'
import { isAtCurrentSchema } from './open-ledger'
import { openLedger, type LedgerStore } from './store'

/*
 * The ledger's shape and its migration chain, split out of store-write.test.ts to stay inside the
 * repository's per-file line budget. Every expectation is a literal: a constant renamed together
 * with its DDL must not be able to keep these tests green.
 */
const LEDGER_TABLE_NAMES = [
  'steward_budget_reservations',
  'steward_control_audit',
  'steward_control_state',
  'steward_cursor',
  'steward_decisions',
  'steward_events',
  'steward_im_replies',
  'steward_lease',
  'steward_look_state',
  'steward_origin_claims',
  'steward_project_events',
  'steward_projects',
  'steward_remote_refs',
  'steward_router_overrides',
  'steward_run_costs',
  'steward_run_outcomes',
  'steward_runs',
  'steward_schedule_occurrences',
  'steward_schedules',
  'steward_suggestions',
  'steward_tasks',
  'steward_triggers'
]
// The v6 project-event shape. v7 adds the marker and v8 the dedupe columns; listings are written out.
const PROJECT_EVENT_COLUMN_NAMES = ['id', 'projectId', 'kind', 'payload', 'at']
const V3_RUN_COLUMN_NAMES = [
  'id',
  'taskId',
  'agent',
  'agent_command',
  'providerSessionId',
  'launchCommand',
  'cwd',
  'environmentId',
  'agent_args',
  'agent_env',
  'state',
  'startedAt',
  'endedAt'
]
const V4_RUN_COLUMN_NAMES = [...V3_RUN_COLUMN_NAMES, 'pty_id']
const V5_RUN_COLUMN_NAMES = [...V4_RUN_COLUMN_NAMES, 'worktree_id']
const V5_RUN_COLUMNS_SQL = `${V3_RUN_COLUMN_NAMES.join(', ')}, pty_id, worktree_id`
/** v7 adds the decision marker to both tables; the new-shape listings are written out for the same reason. */
// v9 adds the monotone cursor to every table a delta read follows.
const V8_RUN_COLUMN_NAMES = [
  ...V5_RUN_COLUMN_NAMES,
  'handledAt',
  'attemptOf',
  'baseSha',
  'updatedAt'
]
const V8_PROJECT_EVENT_COLUMN_NAMES = [
  ...PROJECT_EVENT_COLUMN_NAMES,
  'handledAt',
  'runId',
  'taskId',
  'dedupeKey',
  'updatedAt'
]

// Schema version 1 as Task 2 shipped it. Written out literally so the migration is tested
// against the real old shape, not against a shape derived from today's constants.
const V1_SCHEMA_SQL = `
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
  createdAt INTEGER NOT NULL
);
CREATE TABLE steward_runs (
  id TEXT PRIMARY KEY,
  taskId TEXT NOT NULL,
  agent TEXT NOT NULL,
  providerSessionId TEXT,
  launchCommand TEXT NOT NULL,
  cwd TEXT NOT NULL,
  environmentId TEXT NOT NULL,
  state TEXT NOT NULL,
  startedAt INTEGER NOT NULL,
  endedAt INTEGER
);
CREATE INDEX steward_runs_taskId ON steward_runs (taskId);
CREATE TABLE steward_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runId TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  at INTEGER NOT NULL
);
`

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-schema-'))
  temporaryDirectories.push(directory)
  return directory
}

function temporaryLedgerPath(): string {
  return join(temporaryDirectory(), 'ledger.db')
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

/** Run an action that must throw and hand back the error without a type assertion. */
function thrownBy(action: () => void): Error {
  try {
    action()
  } catch (error) {
    if (error instanceof Error) {
      return error
    }
    throw new Error(`expected an Error, received ${String(error)}`)
  }
  throw new Error('expected the call to throw')
}

/** Read the sqlite primary result code node:sqlite attaches to a driver error. */
function sqliteErrcode(error: unknown): number | undefined {
  if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number') {
    return error.errcode & 0xff
  }
  return undefined
}

function createV1Ledger(path: string, options: { preexistingAgentEnvColumn?: boolean } = {}): void {
  raw(path, (db) => {
    db.exec(V1_SCHEMA_SQL)
    db.prepare('INSERT INTO steward_projects VALUES (?, ?, ?, ?, ?)').run(
      'p1',
      'r::/tmp/a',
      'folder',
      'restricted',
      11
    )
    db.prepare('INSERT INTO steward_tasks VALUES (?, ?, ?, ?, ?, ?)').run(
      't1',
      'p1',
      '写一份报告',
      '含结论与证据',
      'running',
      12
    )
    db.prepare(
      'INSERT INTO steward_runs (id, taskId, agent, providerSessionId, launchCommand, cwd, environmentId, state, startedAt, endedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'run-1',
      't1',
      'claude',
      'sess-1',
      'claude --resume sess-1',
      '/tmp/a',
      '/tmp/a',
      'running',
      13,
      null
    )
    db.prepare('INSERT INTO steward_events (runId, kind, payload, at) VALUES (?, ?, ?, ?)').run(
      'run-1',
      'started',
      '{"n":1}',
      14
    )
    if (options.preexistingAgentEnvColumn) {
      // Makes the v2 migration's second ALTER fail with a duplicate column, which must be
      // reported as-is and must not rebuild or truncate the ledger.
      db.exec("ALTER TABLE steward_runs ADD COLUMN agent_env TEXT NOT NULL DEFAULT '{}'")
    }
    db.exec('PRAGMA user_version = 1')
  })
}

/**
 * A v3 ledger: the v1 shape plus the three recipe columns the v1→v2→v3 steps add. Built by
 * running those steps literally, so the v3→v4 migration is exercised against the real old shape.
 */
function createV3Ledger(path: string): void {
  createV1Ledger(path)
  raw(path, (db) => {
    db.exec("ALTER TABLE steward_runs ADD COLUMN agent_args TEXT NOT NULL DEFAULT ''")
    db.exec("ALTER TABLE steward_runs ADD COLUMN agent_env TEXT NOT NULL DEFAULT '{}'")
    db.exec("ALTER TABLE steward_runs ADD COLUMN agent_command TEXT NOT NULL DEFAULT ''")
    db.prepare("UPDATE steward_runs SET agent_args = '--model opus' WHERE id = 'run-1'").run()
    db.prepare("UPDATE steward_runs SET agent_command = 'claude' WHERE id = 'run-1'").run()
    db.exec('PRAGMA user_version = 3')
  })
}

/** A v4 ledger: v3 plus the pty column, with a session recorded so the migration has data to keep. */
function createV4Ledger(path: string): void {
  createV3Ledger(path)
  raw(path, (db) => {
    db.exec("ALTER TABLE steward_runs ADD COLUMN pty_id TEXT NOT NULL DEFAULT ''")
    db.prepare("UPDATE steward_runs SET pty_id = 'pty-4' WHERE id = 'run-1'").run()
    db.exec('PRAGMA user_version = 4')
  })
}

/** A v5 ledger: v4 plus the workspace column, with a workspace recorded so the migration has data to keep. */
function createV5Ledger(path: string): void {
  createV4Ledger(path)
  raw(path, (db) => {
    db.exec("ALTER TABLE steward_runs ADD COLUMN worktree_id TEXT NOT NULL DEFAULT ''")
    db.prepare("UPDATE steward_runs SET worktree_id = 'repo::/tmp/a' WHERE id = 'run-1'").run()
    db.exec('PRAGMA user_version = 5')
  })
}

/** The v6 project-event table, written out literally: the migration is tested against the real DDL. */
const PROJECT_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS steward_project_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS steward_project_events_project ON steward_project_events (projectId, id);
`

/**
 * A file stamped with this build's version whose `steward_runs` still lacks the v5 column — the shape
 * a current stamp over a v5-era run table has. Built by hand because no migration step produces it,
 * and stamped at the *current* version so the probe is what has to catch it: an older stamp would
 * simply be upgraded first and only then reported.
 */
function createV8StampOverV4RunTable(path: string): void {
  createV4Ledger(path)
  raw(path, (db) => {
    db.exec(PROJECT_EVENTS_DDL)
    db.exec('ALTER TABLE steward_project_events ADD COLUMN handledAt INTEGER')
    db.exec('ALTER TABLE steward_runs ADD COLUMN handledAt INTEGER')
    // The three v8 tables are present, so the stamp is refused for the missing *column*, not for a
    // missing table: that is the probe this fixture exists to exercise.
    for (const table of ['steward_decisions', 'steward_router_overrides', 'steward_run_outcomes']) {
      db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`)
    }
    db.exec('PRAGMA user_version = 8')
  })
}

/**
 * A v6 ledger: v5 plus the project-event table, with one such event recorded so the v6→v7 step has
 * project-level data it must keep. Built by running the real v5 DDL and the v6 one literally.
 */
function createV6Ledger(path: string): void {
  createV5Ledger(path)
  raw(path, (db) => {
    db.exec(PROJECT_EVENTS_DDL)
    db.prepare(
      'INSERT INTO steward_project_events (projectId, kind, payload, at) VALUES (?, ?, ?, ?)'
    ).run('p1', 'note', '{"text":"v6 note"}', 21)
    db.exec('PRAGMA user_version = 6')
  })
}

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed by the test
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('schema v7', () => {
  it('creates v6 directly with the recovery columns, the events runId index and the project events table', () => {
    const path = temporaryLedgerPath()
    openAt(path).close()
    raw(path, (db) => {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
        CURRENT_SCHEMA_VERSION
      )
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        .all()
        .map((row) => String(row.name))
      expect(tables).toEqual(LEDGER_TABLE_NAMES)
      const columns = db
        .prepare('PRAGMA table_info(steward_runs)')
        .all()
        .map((row) => String(row.name))
      expect(columns).toEqual(V8_RUN_COLUMN_NAMES)
      const projectEventColumns = db
        .prepare('PRAGMA table_info(steward_project_events)')
        .all()
        .map((row) => String(row.name))
      expect(projectEventColumns).toEqual(V8_PROJECT_EVENT_COLUMN_NAMES)
      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('steward_runs', 'steward_events', 'steward_project_events')"
        )
        .all()
        .map((row) => String(row.name))
      expect(indexes).toEqual(
        expect.arrayContaining([
          'steward_runs_taskId',
          'steward_events_runId',
          'steward_project_events_project'
        ])
      )
    })
  })

  it('upgrades a v1 ledger to v7 without losing a row', () => {
    const path = temporaryLedgerPath()
    createV1Ledger(path)
    const store = openAt(path)
    expect(store.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION)
    const open = store.listOpenRuns()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({
      id: 'run-1',
      taskId: 't1',
      agent: 'claude',
      agentCommand: '',
      providerSessionId: 'sess-1',
      launchCommand: 'claude --resume sess-1',
      agentArgs: '',
      agentEnv: {},
      ptyId: '',
      state: 'running'
    })
    store.close()

    raw(path, (db) => {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
        CURRENT_SCHEMA_VERSION
      )
      const columns = db
        .prepare('PRAGMA table_info(steward_runs)')
        .all()
        .map((row) => String(row.name))
      expect(columns).toEqual(expect.arrayContaining(['agent_args', 'agent_env', 'agent_command']))
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_projects').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_tasks').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_events').get()?.c)).toBe(1)
      const row = db
        .prepare(`SELECT ${V5_RUN_COLUMNS_SQL} FROM steward_runs WHERE id = ?`)
        .get('run-1')
      expect(row?.agent_args).toBe('')
      expect(row?.agent_env).toBe('{}')
      expect(row?.agent_command).toBe('')
      expect(row?.providerSessionId).toBe('sess-1')
      expect(row?.pty_id).toBe('')
    })
  })

  it('upgrades a v2 ledger to v7 by adding the agent command only', () => {
    const path = temporaryLedgerPath()
    // A v2 ledger is v1 plus the two recipe columns; build it by running the v1 steps literally.
    createV1Ledger(path)
    raw(path, (db) => {
      db.exec("ALTER TABLE steward_runs ADD COLUMN agent_args TEXT NOT NULL DEFAULT ''")
      db.exec("ALTER TABLE steward_runs ADD COLUMN agent_env TEXT NOT NULL DEFAULT '{}'")
      db.prepare("UPDATE steward_runs SET agent_args = '--model opus' WHERE id = 'run-1'").run()
      db.exec('PRAGMA user_version = 2')
    })

    const store = openAt(path)
    expect(store.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION)
    const open = store.listOpenRuns()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({
      id: 'run-1',
      agentArgs: '--model opus',
      agentCommand: '',
      ptyId: '',
      providerSessionId: 'sess-1',
      state: 'running'
    })
  })

  it('upgrades a v3 ledger to v7, keeping every row', () => {
    const path = temporaryLedgerPath()
    createV3Ledger(path)

    const store = openAt(path)
    expect(store.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION)
    const open = store.listOpenRuns()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({
      id: 'run-1',
      taskId: 't1',
      agentArgs: '--model opus',
      agentCommand: 'claude',
      providerSessionId: 'sess-1',
      launchCommand: 'claude --resume sess-1',
      cwd: '/tmp/a',
      environmentId: '/tmp/a',
      // Nothing recorded a pty before v4, so migrated rows must read as "unknown", not a guess.
      ptyId: '',
      state: 'running',
      startedAt: 13
    })
    store.close()

    raw(path, (db) => {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
        CURRENT_SCHEMA_VERSION
      )
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_runs').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_events').get()?.c)).toBe(1)
      const row = db
        .prepare(`SELECT ${V5_RUN_COLUMNS_SQL} FROM steward_runs WHERE id = ?`)
        .get('run-1')
      expect(row?.agent_args).toBe('--model opus')
      expect(row?.pty_id).toBe('')
      expect(row?.providerSessionId).toBe('sess-1')
    })
  })

  it('upgrades a v4 ledger to v7 by adding the worktree only, keeping the recorded pty', () => {
    const path = temporaryLedgerPath()
    createV4Ledger(path)

    const store = openAt(path)
    expect(store.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION)
    const open = store.listOpenRuns()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({
      id: 'run-1',
      agentCommand: 'claude',
      providerSessionId: 'sess-1',
      launchCommand: 'claude --resume sess-1',
      cwd: '/tmp/a',
      // The v4 session survives: the migration may not lose the liveness evidence.
      ptyId: 'pty-4',
      // Nothing recorded a workspace before v5, so migrated rows read as "unknown", not "".
      worktreeId: '',
      state: 'running',
      startedAt: 13
    })
    store.close()

    raw(path, (db) => {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
        CURRENT_SCHEMA_VERSION
      )
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_runs').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_events').get()?.c)).toBe(1)
      const row = db
        .prepare(`SELECT ${V5_RUN_COLUMNS_SQL} FROM steward_runs WHERE id = ?`)
        .get('run-1')
      expect(row?.pty_id).toBe('pty-4')
      expect(row?.worktree_id).toBe('')
    })
  })

  it('upgrades a v5 ledger to v7 by adding the project events table only, keeping every row', () => {
    const path = temporaryLedgerPath()
    createV5Ledger(path)

    const store = openAt(path)
    expect(store.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION)
    // Reads through the store still work, and the new table is usable through the new API.
    expect(store.listProjects().map((project) => project.id)).toEqual(['p1'])
    const open = store.listOpenRuns()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({
      id: 'run-1',
      agentCommand: 'claude',
      providerSessionId: 'sess-1',
      ptyId: 'pty-4',
      worktreeId: 'repo::/tmp/a',
      state: 'running',
      startedAt: 13
    })
    store.addProjectNote('p1', '留存下来的留言', 2000)
    expect(store.listProjectEvents('p1')).toMatchObject([{ kind: 'note', at: 2000 }])
    store.close()

    raw(path, (db) => {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
        CURRENT_SCHEMA_VERSION
      )
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_projects').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_tasks').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_runs').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_events').get()?.c)).toBe(1)
      const row = db
        .prepare(`SELECT ${V5_RUN_COLUMNS_SQL} FROM steward_runs WHERE id = ?`)
        .get('run-1')
      expect(row?.pty_id).toBe('pty-4')
      expect(row?.worktree_id).toBe('repo::/tmp/a')
    })
  })

  it('reports a failed migration as-is and leaves the v1 ledger intact', () => {
    const path = temporaryLedgerPath()
    createV1Ledger(path, { preexistingAgentEnvColumn: true })
    const before = readFileSync(path)
    const error = thrownBy(() => openLedger(path))
    expect(error.message).toMatch(/duplicate column name/i)
    expect(error.message).not.toMatch(/steward_ledger_unreadable/)
    expect(Buffer.compare(readFileSync(path), before)).toBe(0)

    raw(path, (db) => {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(1)
      const columns = db
        .prepare('PRAGMA table_info(steward_runs)')
        .all()
        .map((row) => String(row.name))
      // The rolled-back migration must not leave its first ALTER behind.
      expect(columns).not.toContain('agent_args')
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_runs').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_events').get()?.c)).toBe(1)
      expect(String(db.prepare('SELECT payload FROM steward_events').get()?.payload)).toBe(
        '{"n":1}'
      )
    })
  })

  it('keeps the driver error as the cause of an unreadable ledger', () => {
    const path = temporaryLedgerPath()
    writeFileSync(path, 'not a database')
    const error = thrownBy(() => openLedger(path))
    expect(error.message).toBe('steward_ledger_unreadable')
    expect(sqliteErrcode(error.cause)).toBe(26)
    expect(readFileSync(path).toString()).toBe('not a database')
  })

  it('rejects a ledger stamped with this build version that is missing a column', () => {
    const path = temporaryLedgerPath()
    // Every current table is there, one v5 column is not: the stamp alone must not make this readable.
    createV8StampOverV4RunTable(path)

    const error = thrownBy(() => openLedger(path))
    // Report, never repair: the ledger is the record and this build must not guess at its shape.
    expect(error.message).toBe('steward_ledger_unreadable')
    const cause = error.cause instanceof Error ? error.cause.message : ''
    expect(cause).toContain('steward_runs.worktree_id')
    raw(path, (db) => {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
        CURRENT_SCHEMA_VERSION
      )
      const columns = db
        .prepare('PRAGMA table_info(steward_runs)')
        .all()
        .map((row) => String(row.name))
      expect(columns).not.toContain('worktree_id')
    })
  })

  it('reports a ledger whose stamp is older than its run table, instead of opening it', () => {
    const path = temporaryLedgerPath()
    // A v5 stamp over a v4 run table: the upgrade has no step left that adds the missing column, so
    // the post-migration probe has to catch it rather than let the first query fail at run time.
    createV4Ledger(path)
    raw(path, (db) => db.exec('PRAGMA user_version = 5'))

    const error = thrownBy(() => openLedger(path))
    expect(error.message).toBe('steward_ledger_unreadable')
    const cause = error.cause instanceof Error ? error.cause.message : ''
    expect(cause).toContain('steward_runs.worktree_id')
  })

  describe('a migration another process already finished', () => {
    it('reads a file at this build version as current', () => {
      const path = temporaryLedgerPath()
      openAt(path).close()
      raw(path, (db) => {
        expect(isAtCurrentSchema(db)).toBe(true)
      })
    })

    it('does not read an unmigrated file as current', () => {
      const path = temporaryLedgerPath()
      createV1Ledger(path)
      raw(path, (db) => {
        // The retry after a failed migration must not continue on this: it is a real old ledger, not
        // a ledger some other process just finished.
        expect(isAtCurrentSchema(db)).toBe(false)
      })
    })

    it('does not read a column-less ledger as current, even at the right version', () => {
      const path = temporaryLedgerPath()
      createV8StampOverV4RunTable(path)
      raw(path, (db) => {
        expect(isAtCurrentSchema(db)).toBe(false)
      })
    })
  })

  describe('schema v7', () => {
    function tableColumns(db: SyncDatabase, table: string): string[] {
      return db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => String(row.name))
    }

    it('creates v7 directly with the decision marker on both tables, unhandled', () => {
      const path = temporaryLedgerPath()
      openAt(path).close()
      raw(path, (db) => {
        expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
          CURRENT_SCHEMA_VERSION
        )
        expect(tableColumns(db, 'steward_runs')).toEqual(V8_RUN_COLUMN_NAMES)
        expect(tableColumns(db, 'steward_project_events')).toEqual(V8_PROJECT_EVENT_COLUMN_NAMES)
      })
    })

    it('upgrades a v6 ledger in place, keeping every row and marking nothing as handled', () => {
      const path = temporaryLedgerPath()
      createV6Ledger(path)

      const store = openAt(path)
      expect(store.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION)
      const [run] = store.listRuns()
      expect(run).toMatchObject({ id: 'run-1', ptyId: 'pty-4', worktreeId: 'repo::/tmp/a' })
      expect(run?.handled).toBe(false)
      const [event] = store.listProjectEvents('p1')
      expect(event).toMatchObject({ kind: 'note', payload: '{"text":"v6 note"}', at: 21 })
      expect(event?.handled).toBe(false)
      store.close()

      raw(path, (db) => {
        expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
          CURRENT_SCHEMA_VERSION
        )
        expect(Number(db.prepare('SELECT count(*) AS c FROM steward_projects').get()?.c)).toBe(1)
        expect(Number(db.prepare('SELECT count(*) AS c FROM steward_tasks').get()?.c)).toBe(1)
        expect(Number(db.prepare('SELECT count(*) AS c FROM steward_runs').get()?.c)).toBe(1)
        expect(Number(db.prepare('SELECT count(*) AS c FROM steward_events').get()?.c)).toBe(1)
        expect(
          Number(db.prepare('SELECT count(*) AS c FROM steward_project_events').get()?.c)
        ).toBe(1)
        // The marker starts out unset on existing rows: an upgrade never claims a person looked.
        expect(db.prepare('SELECT handledAt FROM steward_runs').get()?.handledAt).toBeNull()
        expect(
          db.prepare('SELECT handledAt FROM steward_project_events').get()?.handledAt
        ).toBeNull()
        expect(String(db.prepare('SELECT payload FROM steward_events').get()?.payload)).toBe(
          '{"n":1}'
        )
      })
    })

    it('upgrades a v1 ledger all the way to v7 without losing a row', () => {
      const path = temporaryLedgerPath()
      createV1Ledger(path)

      const store = openAt(path)
      expect(store.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION)
      expect(store.listOpenRuns()).toHaveLength(1)
      store.close()
      raw(path, (db) => {
        expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
          CURRENT_SCHEMA_VERSION
        )
        expect(tableColumns(db, 'steward_runs')).toContain('handledAt')
      })
    })

    it('opens a v6 ledger whose marker columns a concurrent writer already added', () => {
      const path = temporaryLedgerPath()
      createV6Ledger(path)
      raw(path, (db) => {
        // Both ALTERs landed but the stamp did not: the losing opener races exactly this file.
        db.exec('ALTER TABLE steward_runs ADD COLUMN handledAt INTEGER')
        db.exec('ALTER TABLE steward_project_events ADD COLUMN handledAt INTEGER')
      })

      const store = openAt(path)
      expect(store.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION)
      expect(store.listRuns()[0]?.handled).toBe(false)
    })

    it('rejects a v7-marked ledger whose v7 column is missing, instead of opening it', () => {
      const path = temporaryLedgerPath()
      createV6Ledger(path)
      raw(path, (db) => {
        // v7 is an upgrade source now, so this file is migrated and then rejected by the probe after
        // the upgrade: no step adds a v7 column to a v7-marked ledger, so the shape stays wrong. The
        // migration must not invent the column either.
        db.exec('ALTER TABLE steward_runs ADD COLUMN handledAt INTEGER')
        db.exec('PRAGMA user_version = 7')
      })

      const error = thrownBy(() => openLedger(path))
      expect(error.message).toBe('steward_ledger_unreadable')
      const cause = error.cause instanceof Error ? error.cause.message : ''
      expect(cause).toContain('steward_project_events.handledAt')
      raw(path, (db) => {
        expect(tableColumns(db, 'steward_project_events')).not.toContain('handledAt')
      })
    })
  })
})

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedger, type LedgerStore } from './store'

// The four ledger tables and the run columns are spelled out here on purpose: a test that
// reads the expectations from the implementation cannot catch a constant renamed together
// with its DDL.
const LEDGER_TABLE_NAMES = ['steward_events', 'steward_projects', 'steward_runs', 'steward_tasks']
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
const V3_RUN_COLUMNS_SQL =
  'id, taskId, agent, agent_command, providerSessionId, launchCommand, cwd, environmentId, agent_args, agent_env, state, startedAt, endedAt'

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
  const directory = mkdtempSync(join(tmpdir(), 'steward-write-'))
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

function freshLedger(): { store: LedgerStore; path: string } {
  const path = temporaryLedgerPath()
  return { store: openAt(path), path }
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

function seedTask(store: LedgerStore): string {
  const project = store.upsertProject({
    id: 'p1',
    worktreeId: 'r::/tmp/a',
    kind: 'folder',
    permissionLevel: 'restricted'
  })
  return store.createTask({
    id: 't1',
    projectId: project.id,
    goal: '写一份报告',
    acceptance: '含结论与证据'
  }).id
}

afterEach(() => {
  vi.restoreAllMocks()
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

describe('ledger writes', () => {
  it('startRun is idempotent for the same task + session + environment', () => {
    const { store } = freshLedger()
    const taskId = seedTask(store)
    const a = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: 'sess-1',
      launchCommand: 'claude --resume sess-1',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    const b = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: 'sess-1',
      launchCommand: 'claude --resume sess-1',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    expect(a.created).toBe(true)
    expect(b.created).toBe(false)
    expect(b.run.id).toBe(a.run.id)
    expect(store.listOpenRuns()).toHaveLength(1)
  })

  it('startRun creates a new run every time the provider session is unknown', () => {
    const { store } = freshLedger()
    const taskId = seedTask(store)
    const input = {
      taskId,
      agent: 'claude' as const,
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    }
    const a = store.startRun(input)
    const b = store.startRun(input)
    expect(a.created).toBe(true)
    expect(b.created).toBe(true)
    expect(a.run.id).not.toBe(b.run.id)
    expect(store.listOpenRuns()).toHaveLength(2)
  })

  it('startRun keys idempotency on the environment as well as the session', () => {
    const { store } = freshLedger()
    const taskId = seedTask(store)
    const base = {
      taskId,
      agent: 'claude' as const,
      providerSessionId: 'sess-1',
      launchCommand: 'claude --resume sess-1',
      cwd: '/tmp/a'
    }
    const a = store.startRun({ ...base, environmentId: '/tmp/a' })
    const b = store.startRun({ ...base, environmentId: '/tmp/b' })
    expect(a.created).toBe(true)
    expect(b.created).toBe(true)
    expect(b.run.id).not.toBe(a.run.id)
    expect(store.listOpenRuns()).toHaveLength(2)
  })

  it('startRun records the recovery recipe and honours a caller-supplied id', () => {
    const { store } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      id: 'run-fixed',
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude --model opus',
      agentArgs: '--model opus',
      agentEnv: { HTTPS_PROXY: 'http://proxy' },
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    expect(run.id).toBe('run-fixed')
    expect(run.agentArgs).toBe('--model opus')
    expect(run.agentEnv).toEqual({ HTTPS_PROXY: 'http://proxy' })
    expect(store.listOpenRuns()).toEqual([run])
  })

  it('finishRun removes the run from the open list and keeps the event log', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.appendEvent({ runId: run.id, kind: 'started', payload: '{}', at: Date.now() })
    store.finishRun(run.id, 'finished')
    expect(store.listOpenRuns()).toEqual([])
    const events = raw(path, (db) =>
      Number(
        db.prepare('SELECT count(*) AS count FROM steward_events WHERE runId = ?').get(run.id)
          ?.count
      )
    )
    expect(events).toBe(1)
  })

  it('finishRun stamps endedAt when the caller omits it', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    const before = Date.now()
    store.finishRun(run.id, 'failed')
    const row = raw(path, (db) =>
      db.prepare('SELECT state, endedAt FROM steward_runs WHERE id = ?').get(run.id)
    )
    expect(row?.state).toBe('failed')
    expect(Number(row?.endedAt)).toBeGreaterThanOrEqual(before)
  })

  it('finishRun refuses a run id that does not exist', () => {
    const { store } = freshLedger()
    expect(() => store.finishRun('missing-run', 'finished')).toThrow(/missing-run/)
  })

  it('finishRun writes the state change and the failure event in one transaction', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.finishRun(run.id, 'needs-human', 4242, {
      kind: 'failed',
      payload: '{"reason":"resume-failed"}',
      at: 4200
    })

    expect(store.listOpenRuns()).toEqual([])
    raw(path, (db) => {
      const row = db.prepare('SELECT state, endedAt FROM steward_runs WHERE id = ?').get(run.id)
      expect(row?.state).toBe('needs-human')
      expect(Number(row?.endedAt)).toBe(4242)
      const events = db
        .prepare('SELECT kind, payload, at FROM steward_events WHERE runId = ?')
        .all(run.id)
      expect(events).toHaveLength(1)
      expect(String(events[0].kind)).toBe('failed')
      expect(String(events[0].payload)).toBe('{"reason":"resume-failed"}')
      expect(Number(events[0].at)).toBe(4200)
    })
  })

  it('finishRun leaves no event behind when the run does not exist', () => {
    const { store, path } = freshLedger()
    expect(() =>
      store.finishRun('missing-run', 'failed', 1, { kind: 'failed', payload: '{}', at: 1 })
    ).toThrow(/missing-run/)
    const eventCount = raw(path, (db) =>
      Number(db.prepare('SELECT count(*) AS count FROM steward_events').get()?.count)
    )
    expect(eventCount).toBe(0)
  })

  it('keeps writing after a write fails inside its transaction', () => {
    const { store } = freshLedger()
    // finishRun throws after the transaction opened; the write guard must be released anyway.
    expect(() => store.finishRun('missing-run', 'finished')).toThrow(/missing-run/)
    const project = store.upsertProject({
      id: 'p-after-failure',
      worktreeId: 'r::/x',
      kind: 'folder',
      permissionLevel: 'restricted'
    })
    expect(project.id).toBe('p-after-failure')
  })

  it('keeps writing after BEGIN IMMEDIATE itself fails', () => {
    const { store, path } = freshLedger()
    const blocker = new SyncDatabase(path)
    try {
      blocker.exec('BEGIN IMMEDIATE')
      // The store connection waits busy_timeout (5s) and then reports SQLITE_BUSY from BEGIN.
      expect(() =>
        store.upsertProject({
          id: 'p-blocked',
          worktreeId: 'r::/x',
          kind: 'folder',
          permissionLevel: 'restricted'
        })
      ).toThrow(/locked|busy/i)
    } finally {
      blocker.exec('ROLLBACK')
      blocker.close()
    }
    // Before the fix the guard stayed latched and every later write reported "overlapped".
    const project = store.upsertProject({
      id: 'p-after-lock',
      worktreeId: 'r::/x',
      kind: 'folder',
      permissionLevel: 'restricted'
    })
    expect(project.id).toBe('p-after-lock')
  })

  it('appendEvent only appends; it never rewrites earlier events', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.appendEvent({ runId: run.id, kind: 'started', payload: '{"n":1}', at: 1 })
    store.appendEvent({ runId: run.id, kind: 'report', payload: '{"n":2}', at: 2 })
    const rows = raw(path, (db) =>
      db.prepare('SELECT id, payload FROM steward_events WHERE runId = ? ORDER BY id').all(run.id)
    )
    expect(rows.map((row) => String(row.payload))).toEqual(['{"n":1}', '{"n":2}'])
    expect(Number(rows[1].id)).toBe(Number(rows[0].id) + 1)
  })

  it('upsertProject creates once and updates the workspace facts in place, keeping createdAt', () => {
    const { store } = freshLedger()
    const created = store.upsertProject({
      id: 'p1',
      worktreeId: 'r::/tmp/a',
      kind: 'folder',
      permissionLevel: 'restricted'
    })
    const updated = store.upsertProject({
      id: 'p1',
      worktreeId: 'r::/tmp/a',
      kind: 'git',
      permissionLevel: 'full'
    })
    expect(updated).toEqual({
      id: 'p1',
      worktreeId: 'r::/tmp/a',
      kind: 'git',
      // Permission is owned by its own setter: an upsert only seeds it when the row is inserted.
      permissionLevel: 'restricted',
      createdAt: created.createdAt
    })
  })

  it('createTask stores goal and acceptance with a running state', () => {
    const { store } = freshLedger()
    const project = store.upsertProject({
      id: 'p1',
      worktreeId: 'r::/tmp/a',
      kind: 'folder',
      permissionLevel: 'restricted'
    })
    const before = Date.now()
    const task = store.createTask({
      id: 't1',
      projectId: project.id,
      goal: '写一份报告',
      acceptance: '含结论与证据'
    })
    expect(task).toMatchObject({
      id: 't1',
      projectId: 'p1',
      goal: '写一份报告',
      acceptance: '含结论与证据',
      state: 'running'
    })
    expect(task.createdAt).toBeGreaterThanOrEqual(before)
    expect(task.createdAt).toBeLessThanOrEqual(Date.now())
  })

  it('bindProviderSession backfills the provider session', () => {
    const { store } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.bindProviderSession(run.id, 'sess-1')
    expect(store.listOpenRuns()[0].providerSessionId).toBe('sess-1')
  })

  it('bindProviderSession archives the current run when another run already owns the tuple', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const owner = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: 'sess-1',
      launchCommand: 'claude --resume sess-1',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    const duplicate = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.bindProviderSession(duplicate.run.id, 'sess-1')

    expect(store.listOpenRuns().map((run) => run.id)).toEqual([owner.run.id])
    const archived = raw(path, (db) =>
      db
        .prepare('SELECT state, providerSessionId FROM steward_runs WHERE id = ?')
        .get(duplicate.run.id)
    )
    expect(archived?.state).toBe('archived')
    expect(archived?.providerSessionId).toBe('sess-1')
    const events = raw(path, (db) =>
      db.prepare('SELECT kind, payload FROM steward_events WHERE runId = ?').all(duplicate.run.id)
    )
    expect(events.map((event) => String(event.kind))).toEqual(['archived'])
    expect(String(events[0].payload)).toContain(owner.run.id)
    const runCount = raw(path, (db) =>
      Number(db.prepare('SELECT count(*) AS count FROM steward_runs').get()?.count)
    )
    expect(runCount).toBe(2)
  })

  it('listOpenRuns returns launching, running and recovering runs but not terminal states', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const start = (environmentId: string) =>
      store.startRun({
        taskId,
        agent: 'claude',
        providerSessionId: null,
        launchCommand: 'claude',
        cwd: '/tmp/a',
        environmentId
      })
    const running = start('/tmp/a')
    const launching = start('/tmp/b')
    const recovering = start('/tmp/c')
    const needsHuman = start('/tmp/d')
    const archived = start('/tmp/e')
    const finished = start('/tmp/f')
    const failed = start('/tmp/g')
    raw(path, (db) => {
      const setState = db.prepare('UPDATE steward_runs SET state = ? WHERE id = ?')
      setState.run('launching', launching.run.id)
      setState.run('recovering', recovering.run.id)
    })
    store.finishRun(needsHuman.run.id, 'needs-human')
    store.finishRun(archived.run.id, 'archived')
    store.finishRun(finished.run.id, 'finished')
    store.finishRun(failed.run.id, 'failed')

    const open = store.listOpenRuns()
    expect(open.map((run) => run.id).sort()).toEqual(
      [running.run.id, launching.run.id, recovering.run.id].sort()
    )
    // The new states must round-trip through the row parser, not be reported unreadable.
    expect(open.map((run) => run.state).sort()).toEqual(['launching', 'recovering', 'running'])
  })

  it('rejects every method after close with a clear error', () => {
    const { store } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.close()
    const closed = /steward_ledger_closed/
    expect(() => store.getSchemaVersion()).toThrow(closed)
    expect(() => store.listOpenRuns()).toThrow(closed)
    expect(() =>
      store.upsertProject({ id: 'p2', worktreeId: 'r::/b', kind: 'git', permissionLevel: 'full' })
    ).toThrow(closed)
    expect(() =>
      store.createTask({ id: 't2', projectId: 'p1', goal: 'g', acceptance: 'a' })
    ).toThrow(closed)
    expect(() =>
      store.startRun({
        taskId,
        agent: 'claude',
        providerSessionId: null,
        launchCommand: 'claude',
        cwd: '/tmp/a',
        environmentId: '/tmp/a'
      })
    ).toThrow(closed)
    expect(() => store.bindProviderSession(run.id, 'sess-2')).toThrow(closed)
    expect(() => store.finishRun(run.id, 'finished')).toThrow(closed)
    expect(() => store.setRunState(run.id, 'recovering')).toThrow(closed)
    expect(() =>
      store.appendEvent({ runId: run.id, kind: 'started', payload: '{}', at: 1 })
    ).toThrow(closed)
  })

  it('close is idempotent', () => {
    const { store } = freshLedger()
    store.close()
    expect(() => store.close()).not.toThrow()
  })
})

describe('schema v3', () => {
  it('creates v3 directly with the recovery columns and the events runId index', () => {
    const path = temporaryLedgerPath()
    openAt(path).close()
    raw(path, (db) => {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(3)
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
      expect(columns).toEqual(V3_RUN_COLUMN_NAMES)
      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('steward_runs', 'steward_events')"
        )
        .all()
        .map((row) => String(row.name))
      expect(indexes).toEqual(
        expect.arrayContaining(['steward_runs_taskId', 'steward_events_runId'])
      )
    })
  })

  it('upgrades a v1 ledger to v3 without losing a row', () => {
    const path = temporaryLedgerPath()
    createV1Ledger(path)
    const store = openAt(path)
    expect(store.getSchemaVersion()).toBe(3)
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
      state: 'running'
    })
    store.close()

    raw(path, (db) => {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(3)
      const columns = db
        .prepare('PRAGMA table_info(steward_runs)')
        .all()
        .map((row) => String(row.name))
      expect(columns).toEqual(expect.arrayContaining(['agent_args', 'agent_env', 'agent_command']))
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_projects').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_tasks').get()?.c)).toBe(1)
      expect(Number(db.prepare('SELECT count(*) AS c FROM steward_events').get()?.c)).toBe(1)
      const row = db
        .prepare(`SELECT ${V3_RUN_COLUMNS_SQL} FROM steward_runs WHERE id = ?`)
        .get('run-1')
      expect(row?.agent_args).toBe('')
      expect(row?.agent_env).toBe('{}')
      expect(row?.agent_command).toBe('')
      expect(row?.providerSessionId).toBe('sess-1')
    })
  })

  it('upgrades a v2 ledger to v3 by adding the agent command only', () => {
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
    expect(store.getSchemaVersion()).toBe(3)
    const open = store.listOpenRuns()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({
      id: 'run-1',
      agentArgs: '--model opus',
      agentCommand: '',
      providerSessionId: 'sess-1',
      state: 'running'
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
})

describe('opening and hardening', () => {
  it('sets the durability pragmas in a safe order on a disk ledger', () => {
    const spy = vi.spyOn(SyncDatabase.prototype, 'pragma')
    openAt(temporaryLedgerPath()).close()
    const calls = spy.mock.calls.map(([sql]) => String(sql))
    expect(calls).toContain('busy_timeout = 5000')
    expect(calls).toContain('foreign_keys = ON')
    expect(calls).toContain('synchronous = FULL')
    expect(calls).toContain('checkpoint_fullfsync = ON')
    expect(calls).toContain('journal_mode = WAL')
    // A locked file must wait rather than report SQLITE_BUSY before the probe runs.
    expect(calls.indexOf('busy_timeout = 5000')).toBeLessThan(calls.indexOf('synchronous = FULL'))
    // journal_mode rewrites the file header, so it only runs once the probe accepted the ledger.
    expect(calls.indexOf('synchronous = FULL')).toBeLessThan(calls.indexOf('journal_mode = WAL'))
  })

  it('creates the ledger directory 0700 and the database file 0600', () => {
    if (process.platform === 'win32') {
      return
    }
    const root = temporaryDirectory()
    const nested = join(root, 'nested')
    const path = join(nested, 'ledger.db')
    openAt(path).close()
    expect(statSync(nested).mode & 0o777).toBe(0o700)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('supports the full write API in memory without filesystem or WAL logic', () => {
    const spy = vi.spyOn(SyncDatabase.prototype, 'pragma')
    const store = openAt(':memory:')
    const calls = spy.mock.calls.map(([sql]) => String(sql))
    expect(calls).not.toContain('journal_mode = WAL')
    expect(store.getSchemaVersion()).toBe(3)

    const project = store.upsertProject({
      id: 'p1',
      worktreeId: 'r::/tmp/a',
      kind: 'folder',
      permissionLevel: 'restricted'
    })
    const task = store.createTask({
      id: 't1',
      projectId: project.id,
      goal: 'g',
      acceptance: 'a'
    })
    const { run } = store.startRun({
      taskId: task.id,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    expect(store.listOpenRuns()).toEqual([run])
  })

  it('reports a diagnosable error, not an unreadable ledger, when the path is a directory', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'ledger.db')
    mkdirSync(path)
    const error = thrownBy(() => openLedger(path))
    expect(error.message).toContain(path)
    expect(error.message).not.toMatch(/steward_ledger_unreadable/)
    expect(error.cause).toBeInstanceOf(Error)
  })
})

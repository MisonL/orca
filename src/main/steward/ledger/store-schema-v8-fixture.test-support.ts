/**
 * A v8 ledger on disk, written out literally — the real v8 DDL, not today's `CREATE_LEDGER_SQL`
 * (which is now v9). Deriving a migration fixture from current constants is how a migration test
 * stops testing anything; both the v9 schema tests and the transition-mode tests read this copy.
 */
import type SyncDatabase from '../../sqlite/sync-database'
import SyncDatabaseCtor from '../../sqlite/sync-database'

export const V8_SCHEMA_SQL = `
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
CREATE UNIQUE INDEX IF NOT EXISTS steward_project_events_dedupe
  ON steward_project_events (projectId, dedupeKey)
  WHERE dedupeKey IS NOT NULL;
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

/** A v8 file with one row in every table the v9 steps touch, stamped `user_version = 8`. */
export function createV8Ledger(path: string): void {
  const db: SyncDatabase = new SyncDatabaseCtor(path)
  try {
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
  } finally {
    db.close()
  }
}

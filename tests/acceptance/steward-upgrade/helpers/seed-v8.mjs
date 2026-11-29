// A v8 steward ledger for the upgrade E2E: the real v8 DDL (copied from the repo fixture) with one
// in-flight run whose cwd is the caller's, so `orca steward verify` can attribute commands to it.
import { DatabaseSync } from 'node:sqlite'
const [path, cwd] = process.argv.slice(2)
if (!path || !cwd) {
  console.error('usage: seed-v8.mjs <ledger> <cwd>')
  process.exit(2)
}
const db = new DatabaseSync(path)
db.exec(`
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
`)
db.prepare('INSERT INTO steward_projects VALUES (?, ?, ?, ?, ?)').run(
  'p1',
  `r::${cwd}`,
  'git',
  'standard',
  1
)
db.prepare(
  'INSERT INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
).run('t1', 'p1', 'goal', 'criteria', 'running', 2)
db.prepare(`INSERT INTO steward_runs (id, taskId, agent, launchCommand, cwd, environmentId, state, startedAt, pty_id, worktree_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
  'run1',
  't1',
  'claude',
  'claude',
  cwd,
  'env1',
  'running',
  Date.now(),
  'pty1',
  `r::${cwd}`
)
db.prepare('INSERT INTO steward_events (runId, kind, payload, at) VALUES (?, ?, ?, ?)').run(
  'run1',
  'started',
  '{}',
  Date.now()
)
db.exec('PRAGMA user_version = 8')
db.close()
console.log(JSON.stringify({ seeded: true, path, cwd }))

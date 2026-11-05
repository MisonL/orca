/** Steward ledger DDL. Bump LEDGER_SCHEMA_VERSION with every shape change; the store stamps it into `PRAGMA user_version`. */

export const LEDGER_SCHEMA_VERSION = 1

/** Tables the store must find in any existing ledger it opens; a versioned file missing one is reported unreadable. */
export const LEDGER_TABLES = [
  'steward_projects',
  'steward_tasks',
  'steward_runs',
  'steward_events'
] as const

// Idempotent: a ledger opened twice must never lose rows, so re-running this is a no-op.
export const CREATE_LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS steward_projects (
  id TEXT PRIMARY KEY,
  worktreeId TEXT NOT NULL,
  kind TEXT NOT NULL,
  permissionLevel TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS steward_tasks (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  goal TEXT NOT NULL,
  acceptance TEXT NOT NULL,
  state TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS steward_runs (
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

CREATE INDEX IF NOT EXISTS steward_runs_taskId ON steward_runs (taskId);

CREATE TABLE IF NOT EXISTS steward_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runId TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  at INTEGER NOT NULL
);
`

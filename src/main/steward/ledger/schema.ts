/** Steward ledger DDL. Bump LEDGER_SCHEMA_VERSION with every shape change; the store stamps it into `PRAGMA user_version`. */

export const LEDGER_SCHEMA_VERSION = 7

/** Tables the store must find in any existing ledger it opens; a versioned file missing one is reported unreadable. */
export const LEDGER_TABLES = [
  'steward_projects',
  'steward_tasks',
  'steward_runs',
  'steward_events',
  'steward_project_events'
] as const

/**
 * Tables a v6 migration creates. A v5-and-older ledger legitimately lacks them, so the presence
 * check skips them until the file has been upgraded; after that they are required like any other.
 */
export const LEDGER_TABLES_ADDED_IN_V6 = ['steward_project_events'] as const

/**
 * The columns this build's tables must have. A file stamped with `LEDGER_SCHEMA_VERSION` but missing
 * one of these is not this build's schema — it would open as "ready" and then fail on the first query
 * that names the column — so the version stamp alone is not enough to accept a ledger.
 */
export const LEDGER_TABLE_COLUMNS: Readonly<
  Record<(typeof LEDGER_TABLES)[number], readonly string[]>
> = {
  steward_projects: ['id', 'worktreeId', 'kind', 'permissionLevel', 'createdAt'],
  steward_tasks: ['id', 'projectId', 'goal', 'acceptance', 'state', 'createdAt'],
  steward_runs: [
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
    'endedAt',
    'pty_id',
    'worktree_id',
    'handledAt'
  ],
  steward_events: ['id', 'runId', 'kind', 'payload', 'at'],
  steward_project_events: ['id', 'projectId', 'kind', 'payload', 'at', 'handledAt']
}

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
  handledAt INTEGER
);

CREATE INDEX IF NOT EXISTS steward_runs_taskId ON steward_runs (taskId);

CREATE TABLE IF NOT EXISTS steward_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runId TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS steward_events_runId ON steward_events (runId);

CREATE TABLE IF NOT EXISTS steward_project_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  at INTEGER NOT NULL,
  handledAt INTEGER
);

CREATE INDEX IF NOT EXISTS steward_project_events_project ON steward_project_events (projectId, id);
`

/** v1 -> v2. In-place ALTERs only: an existing ledger is never rebuilt, dropped or truncated. */
export const MIGRATE_V1_TO_V2_SQL = `
ALTER TABLE steward_runs ADD COLUMN agent_args TEXT NOT NULL DEFAULT '';
ALTER TABLE steward_runs ADD COLUMN agent_env TEXT NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS steward_events_runId ON steward_events (runId);
`

/**
 * v2 -> v3. The command a run actually started is part of its recipe; recovery rebuilds argv from
 * it instead of assuming `claude`. Existing rows keep an empty value, which recovery reads as
 * "not recorded" and falls back to the agent name. Same rules: in place, never rebuilt.
 */
export const MIGRATE_V2_TO_V3_SQL = `
ALTER TABLE steward_runs ADD COLUMN agent_command TEXT NOT NULL DEFAULT '';
`

/**
 * v3 -> v4. Boot must decide whether a run's process is still alive before recovering it, and the
 * only authoritative answer comes from the daemon session that is holding it. Existing rows keep an
 * empty value, which boot reads as "unknown" rather than guessing. Same rules: in place, never rebuilt.
 */
export const MIGRATE_V3_TO_V4_SQL = `
ALTER TABLE steward_runs ADD COLUMN pty_id TEXT NOT NULL DEFAULT '';
`

/**
 * v4 -> v5. Recovery has to put a run back in the workspace it belongs to, not just in the right
 * folder, so the run carries its Orca worktree id. Existing rows keep an empty value, which recovery
 * reads as "no workspace recorded" and falls back to a window-level create. In place, never rebuilt.
 */
export const MIGRATE_V4_TO_V5_SQL = `
ALTER TABLE steward_runs ADD COLUMN worktree_id TEXT NOT NULL DEFAULT '';
`

/**
 * v5 -> v6. Storing the project level needs a home that is not a run's event log: `steward_events`
 * requires a runId, and a permission change or a project note belongs to no run. The v6 shape adds a
 * project-level event table with an index on (projectId, id), for listing a project's history newest
 * first. Nothing old is altered or rebuilt — only new objects are created.
 */
export const MIGRATE_V5_TO_V6_SQL = `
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
 * v6 -> v7. A person looking at a blocked run is a fact the ledger has to keep, and it cannot be a
 * state change: `needs-human` is terminal on purpose, because reviving it would put the run back on
 * the automatic recovery queue that the human never authorised. The marker is therefore its own
 * nullable column — `NULL` means "nobody has looked yet" — on the run and on the project-level event
 * (a launch that failed before it became a run is answered by the same gesture).
 *
 * `ALTER TABLE ... ADD COLUMN` has no `IF NOT EXISTS`, so the columns are listed as data and the
 * migration probes each one before writing it. Two processes can open the same v6 ledger at once,
 * and the loser's upgrade must then find the column already there and continue rather than abort a
 * migration that already succeeded. The SQL below is derived from that list, so the statement applied
 * and the column it is guarded by can never disagree. Existing rows keep `NULL`, which reads as
 * "unhandled" — never as a guess.
 */
export const MIGRATE_V6_TO_V7_COLUMNS = [
  { table: 'steward_runs', column: 'handledAt' },
  { table: 'steward_project_events', column: 'handledAt' }
] as const

export const MIGRATE_V6_TO_V7_SQL = MIGRATE_V6_TO_V7_COLUMNS.map(
  ({ table, column }) => `ALTER TABLE ${table} ADD COLUMN ${column} INTEGER;`
).join('\n')

/** Steward ledger DDL. Bump LEDGER_SCHEMA_VERSION with every shape change; the store stamps it into `PRAGMA user_version`. */

export const LEDGER_SCHEMA_VERSION = 8

/** One column a migration adds: enough to rebuild `ADD COLUMN x TYPE [NOT NULL] [DEFAULT v]` exactly. */
export type LedgerColumn = {
  table: string
  column: string
  type: 'INTEGER' | 'TEXT'
  notNull?: true
  default?: string
}

/**
 * One ordered migration step: `sql` runs as written, then `columns` (when given) are added one by
 * one, each only if the table does not already have it. A step with only `columns` has `sql: ''`.
 */
export type MigrationStep = { sql: string; columns?: readonly LedgerColumn[] }

/**
 * The schema version that first created each table. An older ledger legitimately lacks a table it
 * predates, so the presence check only requires the tables its own version should already have;
 * every table registered here is also resolved after the in-place upgrade runs.
 */
export const LEDGER_TABLES_ADDED_IN = {
  steward_project_events: 6,
  steward_decisions: 8,
  steward_router_overrides: 8,
  steward_run_outcomes: 8
} as const satisfies Record<string, number>

type VersionedLedgerTable = keyof typeof LEDGER_TABLES_ADDED_IN

/** Tables the store must find in any existing ledger it opens; a versioned file missing one is reported unreadable. */
export const LEDGER_TABLES = [
  'steward_projects',
  'steward_tasks',
  'steward_runs',
  'steward_events',
  ...(Object.keys(LEDGER_TABLES_ADDED_IN) as VersionedLedgerTable[])
] as const

/** The version a table first appeared in; 0 for the tables v1 already had. */
export function introducedIn(table: string): number {
  return table in LEDGER_TABLES_ADDED_IN ? LEDGER_TABLES_ADDED_IN[table as VersionedLedgerTable] : 0
}

/**
 * The columns this build's tables must have. A file stamped with `LEDGER_SCHEMA_VERSION` but missing
 * one of these is not this build's schema — it would open as "ready" and then fail on the first query
 * that names the column — so the version stamp alone is not enough to accept a ledger.
 */
export const LEDGER_TABLE_COLUMNS: Readonly<
  Record<(typeof LEDGER_TABLES)[number], readonly string[]>
> = {
  steward_projects: ['id', 'worktreeId', 'kind', 'permissionLevel', 'createdAt'],
  steward_tasks: [
    'id',
    'projectId',
    'goal',
    'acceptance',
    'state',
    'createdAt',
    'parentTaskId',
    'handledAt',
    'attemptCount',
    'acceptanceJson'
  ],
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
    'handledAt',
    'attemptOf',
    'baseSha'
  ],
  steward_events: ['id', 'runId', 'kind', 'payload', 'at'],
  steward_project_events: [
    'id',
    'projectId',
    'kind',
    'payload',
    'at',
    'handledAt',
    'runId',
    'taskId',
    'dedupeKey'
  ],
  steward_decisions: [
    'id',
    'projectId',
    'taskId',
    'runId',
    'triggerId',
    'stage',
    'ruleVersion',
    'snapshotJson',
    'snapshotDigest',
    'at',
    'rule',
    'verdictKind',
    'reason',
    'inputJson',
    'producedJson'
  ],
  steward_router_overrides: ['id', 'projectId', 'rule', 'taskId', 'createdAt'],
  steward_run_outcomes: ['runId', 'taskId', 'outcome', 'evidenceJson', 'decidedBy', 'at']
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
  createdAt INTEGER NOT NULL,
  parentTaskId TEXT,
  handledAt INTEGER,
  attemptCount INTEGER NOT NULL DEFAULT 0,
  acceptanceJson TEXT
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
  handledAt INTEGER,
  attemptOf TEXT,
  baseSha TEXT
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
  handledAt INTEGER,
  runId TEXT,
  taskId TEXT,
  dedupeKey TEXT
);

CREATE INDEX IF NOT EXISTS steward_project_events_project ON steward_project_events (projectId, id);

CREATE UNIQUE INDEX IF NOT EXISTS steward_project_events_dedupe
  ON steward_project_events (projectId, dedupeKey)
  WHERE dedupeKey IS NOT NULL;

CREATE TABLE IF NOT EXISTS steward_decisions (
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

CREATE INDEX IF NOT EXISTS steward_decisions_project ON steward_decisions (projectId, id);
CREATE INDEX IF NOT EXISTS steward_decisions_task ON steward_decisions (taskId, id);

CREATE TABLE IF NOT EXISTS steward_router_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  rule TEXT NOT NULL,
  taskId TEXT,
  createdAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS steward_run_outcomes (
  runId TEXT PRIMARY KEY,
  taskId TEXT NOT NULL,
  outcome TEXT NOT NULL,
  evidenceJson TEXT NOT NULL DEFAULT '{}',
  decidedBy TEXT NOT NULL DEFAULT 'auto',
  at INTEGER NOT NULL
);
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
 * migration that already succeeded. The step is that list alone (`sql: ''`), so the statement applied
 * and the column it is guarded by can never disagree. Existing rows keep `NULL`, which reads as
 * "unhandled" — never as a guess.
 */
export const MIGRATE_V6_TO_V7_COLUMNS: readonly LedgerColumn[] = [
  { table: 'steward_runs', column: 'handledAt', type: 'INTEGER' },
  { table: 'steward_project_events', column: 'handledAt', type: 'INTEGER' }
]

/** The v7 step is columns only; `addMissingColumns` builds the statement, so `sql` is empty. */
export const MIGRATE_V6_TO_V7_SQL: MigrationStep = { sql: '', columns: MIGRATE_V6_TO_V7_COLUMNS }

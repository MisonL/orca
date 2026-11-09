/**
 * v7 -> v8, as three ordered steps (design §3). Split out of `schema.ts` because the three steps
 * plus their column declarations are longer than that file's line budget.
 *
 * The step order is load-bearing and must not be collapsed:
 *   1. tables and the indexes that only need their own columns;
 *   2. the new columns on existing tables, with type, NOT NULL and defaults;
 *   3. the partial unique index on `dedupeKey` — it needs the column step 2 adds, so running it
 *      before that step fails an old ledger with `no such column` and the rollback leaves the file
 *      unopenable for good.
 */
import type { LedgerColumn, MigrationStep } from './schema'

/** The columns v8 adds, applied by the v7 → v8 step as data. `CREATE_LEDGER_SQL` spells out the same v8 shape. */
export const MIGRATE_V7_TO_V8_COLUMNS = [
  { table: 'steward_tasks', column: 'parentTaskId', type: 'TEXT' },
  { table: 'steward_tasks', column: 'handledAt', type: 'INTEGER' },
  { table: 'steward_tasks', column: 'attemptCount', type: 'INTEGER', notNull: true, default: '0' },
  { table: 'steward_tasks', column: 'acceptanceJson', type: 'TEXT' },
  { table: 'steward_runs', column: 'attemptOf', type: 'TEXT' },
  { table: 'steward_runs', column: 'baseSha', type: 'TEXT' },
  { table: 'steward_project_events', column: 'runId', type: 'TEXT' },
  { table: 'steward_project_events', column: 'taskId', type: 'TEXT' },
  { table: 'steward_project_events', column: 'dedupeKey', type: 'TEXT' }
] as const satisfies readonly LedgerColumn[]

/**
 * One `ADD COLUMN` per declaration: `ALTER TABLE ... ADD COLUMN x TYPE [NOT NULL] [DEFAULT v]`.
 * A declaration that only carries a type cannot produce the `attemptCount INTEGER NOT NULL DEFAULT 0`
 * shape, so the type, the constraint and the default are all written from here.
 */
export function columnDefinitionSql({
  column,
  type,
  notNull,
  default: value
}: LedgerColumn): string {
  return `${column} ${type}${notNull ? ' NOT NULL' : ''}${
    value === undefined ? '' : ` DEFAULT ${value}`
  }`
}

export const MIGRATE_V7_TO_V8_STEPS: readonly MigrationStep[] = [
  {
    // Step 1: the three new tables and the indexes that need none of the new columns.
    sql: `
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
  },
  {
    // Step 2: columns on existing tables. Data, not SQL: `ADD COLUMN` has no IF NOT EXISTS, and two
    // openers of the same v7 file race here — the loser probes each column instead of failing.
    sql: '',
    columns: MIGRATE_V7_TO_V8_COLUMNS
  },
  {
    // Step 3: the index depends on `dedupeKey`, so it comes after step 2. Partial, so the existing
    // project events (dedupeKey NULL) never collide. Upserts must repeat the predicate verbatim.
    sql: `
CREATE UNIQUE INDEX IF NOT EXISTS steward_project_events_dedupe
  ON steward_project_events (projectId, dedupeKey)
  WHERE dedupeKey IS NOT NULL;
`
  }
]

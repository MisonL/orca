/**
 * v8 -> v9 (M4 §6.1 / §5.1 / §6.3 / §6.4 / §8.2 / §9, C-M4-18..24), as three ordered steps.
 * Same discipline as `migrate-v7-to-v8.ts`, and for the same reasons:
 *
 *   1. tables and the indexes that need only their own columns;
 *   2. the new columns on existing tables, declared as data (`ADD COLUMN` has no `IF NOT EXISTS`,
 *      and two openers race here);
 *   3. the backfill of the monotone cursors, which needs step 2's columns.
 *
 * **Purely additive** — this is the precondition C-M4-19's transition mode rests on: no column is
 * dropped, renamed, or given a NOT NULL constraint without a default. A binary that is older than
 * this schema must still be able to read a v9 file, because a `verify` that was already running when
 * the upgrade landed opens the ledger a second time after its command finishes.
 *
 * The cursor: rows are rewritten (`UPDATE steward_decisions ... SET at = ?`), so an `at > sinceAt`
 * delta read would miss a row updated in the same millisecond as the high-water mark, and a clock
 * that steps backwards would miss every update until it catches up. `updatedAt` is stamped instead
 * from a counter that only the ledger increments (`steward_cursor`), so the two cannot disagree.
 */
import { V9_TABLE_DDL } from './schema-v9-tables'
import type { LedgerColumn, MigrationStep } from './schema'

/** The v9 column additions, applied by the v8 → v9 step as data. `CREATE_LEDGER_SQL` spells the same shape. */
export const MIGRATE_V8_TO_V9_COLUMNS = [
  { table: 'steward_projects', column: 'autoPausedUntil', type: 'INTEGER' },
  { table: 'steward_projects', column: 'autoPausedReason', type: 'TEXT' },
  { table: 'steward_decisions', column: 'triggerJson', type: 'TEXT' },
  { table: 'steward_decisions', column: 'draftJson', type: 'TEXT' },
  { table: 'steward_decisions', column: 'draftDigest', type: 'TEXT' },
  { table: 'steward_decisions', column: 'updatedAt', type: 'INTEGER' },
  { table: 'steward_runs', column: 'updatedAt', type: 'INTEGER' },
  { table: 'steward_project_events', column: 'updatedAt', type: 'INTEGER' }
] as const satisfies readonly LedgerColumn[]

/** Step 1: the nine v9 tables and the indexes that need none of step 2's columns. */
const V9_TABLES_SQL = V9_TABLE_DDL

/**
 * Step 3: stamp every existing row with a cursor value. The cursor is one number shared by three
 * tables whose `id`s are independent — a run has a text id, its `startedAt` is a wall clock, and
 * neither is comparable with a decision's integer id or with the counter the writer stamps. A
 * remote reader asks `updatedAt > sinceAt`, so the backfill assigns **one ordinal sequence across
 * all three tables**, each table ordered by its own id and offset past the tables before it.
 *
 * Two shapes do not work in SQLite, both measured. A window function repeats the last ordinal for
 * every row, because the UPDATE's row loop runs before the subquery the window needs. And inside
 * the SET's subquery, a target-table name the planner resolves itself (a derived `SELECT id` list,
 * or `FROM … AS run`) hands back the UPDATE's own row, so every run would be compared with itself.
 * The `earlier` / `candidates` scans are the shape the planner leaves to the correlation.
 */
const V9_BACKFILL_SQL = `
UPDATE steward_decisions SET updatedAt = id WHERE updatedAt IS NULL;
UPDATE steward_project_events SET updatedAt = id + (
  SELECT COALESCE(COUNT(*), 0) FROM steward_decisions
) WHERE updatedAt IS NULL;
UPDATE steward_runs
   SET updatedAt = (SELECT COALESCE(COUNT(*), 0) FROM steward_project_events)
                 + (SELECT MAX(earlier.ordinal) FROM (
                      SELECT candidates.id,
                             candidates.id + (SELECT COALESCE(COUNT(*), 0) FROM steward_decisions)
                             + (SELECT COUNT(*) FROM steward_runs AS preceding
                                 WHERE preceding.id <= candidates.id) AS ordinal
                        FROM steward_runs AS candidates
                    ) AS earlier
                     WHERE earlier.id <= steward_runs.id)
 WHERE updatedAt IS NULL;
UPDATE steward_cursor SET value = MAX(
  value,
  COALESCE((SELECT MAX(updatedAt) FROM steward_decisions), 0),
  COALESCE((SELECT MAX(updatedAt) FROM steward_project_events), 0),
  COALESCE((SELECT MAX(updatedAt) FROM steward_runs), 0)
) WHERE name = 'updatedAt';
`

export const MIGRATE_V8_TO_V9_STEPS: readonly MigrationStep[] = [
  { sql: V9_TABLES_SQL },
  { sql: '', columns: MIGRATE_V8_TO_V9_COLUMNS },
  { sql: V9_BACKFILL_SQL }
]

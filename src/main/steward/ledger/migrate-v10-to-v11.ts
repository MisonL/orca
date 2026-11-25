/**
 * v10 -> v11 (M4 §6.4): the two tables the remote projections cursor over gain a real `updatedAt`.
 *
 * Before this, a project's cursor was its `createdAt` (never moves again) and a task's was its runs'
 * stamps (a second attempt on the same task moves none of them), so a client that had already read a
 * row was never told it changed. The columns are stamped by the writers afterwards, exactly like the
 * three tables v9 gave the same column.
 *
 * Purely additive (C-M4-19): two nullable columns, no table touched otherwise.
 */
import type { LedgerColumn, MigrationStep } from './schema'

/** The v10 → v11 column additions, applied as data. `CREATE_LEDGER_SQL` spells the same shape. */
export const MIGRATE_V10_TO_V11_COLUMNS = [
  { table: 'steward_projects', column: 'updatedAt', type: 'INTEGER' },
  { table: 'steward_tasks', column: 'updatedAt', type: 'INTEGER' }
] as const satisfies readonly LedgerColumn[]

/**
 * The backfill, in two rules copied from the v9 step's reasoning: offsets come from `MAX(updatedAt)`
 * over the three tables that already had it (never `COUNT(*)`, which recesses the stamp under rows
 * an earlier upgrade skipped), and the cursor is raised to the new maximum so a client that read
 * before the upgrade is still handed these rows once.
 *
 * Projects have an integer-ish id in no meaningful order, so they take a dense ordinal by id; tasks
 * are ordered by `createdAt` and then by id, because the row's own clock is what the UI shows.
 */
const V11_BACKFILL_SQL = `
UPDATE steward_projects
   SET updatedAt = (SELECT COALESCE(MAX(updatedAt), 0) FROM steward_runs)
                 + (SELECT COUNT(*) FROM steward_projects AS preceding
                     WHERE preceding.id <= steward_projects.id)
 WHERE updatedAt IS NULL;
UPDATE steward_tasks
   SET updatedAt = (SELECT COALESCE(MAX(updatedAt), 0) FROM steward_projects)
                 + (SELECT COUNT(*) FROM steward_tasks AS preceding
                     WHERE preceding.createdAt < steward_tasks.createdAt
                        OR (preceding.createdAt = steward_tasks.createdAt
                            AND preceding.id <= steward_tasks.id))
 WHERE updatedAt IS NULL;
UPDATE steward_cursor SET value = MAX(
  value,
  COALESCE((SELECT MAX(updatedAt) FROM steward_projects), 0),
  COALESCE((SELECT MAX(updatedAt) FROM steward_tasks), 0)
) WHERE name = 'updatedAt';
`

export const MIGRATE_V10_TO_V11_STEPS: readonly MigrationStep[] = [
  { sql: '', columns: MIGRATE_V10_TO_V11_COLUMNS },
  { sql: V11_BACKFILL_SQL }
]

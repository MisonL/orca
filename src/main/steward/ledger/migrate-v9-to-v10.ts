/**
 * v9 -> v10: one additive step. The table is the first thing this build needs that v9 does not have —
 * a schedule's own row (design §5.4: `id, projectId, rrule, text, parserVersion, enabled, nextAt`)
 * plus the two columns the materialisation contract needs (`materializedUntil`, `semanticsPinned`).
 *
 * Kept in its own file for the same reason `migrate-v8-to-v9.ts` is: `schema.ts` is at its line
 * budget, and a migration reads better beside its DDL than inside the create script.
 */
import type { MigrationStep } from './schema'
import { V10_TABLE_DDL } from './schema-v10-tables'

export const MIGRATE_V9_TO_V10_STEPS: readonly MigrationStep[] = [{ sql: V10_TABLE_DDL }]

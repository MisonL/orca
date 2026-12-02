/**
 * v11 -> v12: one additive table for the IM reply target. No existing row is touched; a v11 ledger
 * simply gains an empty sidecar that the next accepted IM event fills.
 */
import type { MigrationStep } from './schema'
import { V12_TABLE_DDL } from './schema-v12-tables'

export const MIGRATE_V11_TO_V12_STEPS: readonly MigrationStep[] = [{ sql: V12_TABLE_DDL }]

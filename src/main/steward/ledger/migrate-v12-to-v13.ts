/**
 * v12 -> v13: one additive table for the global control audit. No existing row is touched; a v12
 * ledger simply gains an empty trail that the next global pause or resume fills.
 */
import type { MigrationStep } from './schema'
import { V13_TABLE_DDL } from './schema-v13-tables'

export const MIGRATE_V12_TO_V13_STEPS: readonly MigrationStep[] = [{ sql: V13_TABLE_DDL }]

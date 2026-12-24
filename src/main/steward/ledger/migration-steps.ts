import {
  MIGRATE_V1_TO_V2_SQL,
  MIGRATE_V2_TO_V3_SQL,
  MIGRATE_V3_TO_V4_SQL,
  MIGRATE_V4_TO_V5_SQL,
  MIGRATE_V5_TO_V6_SQL,
  MIGRATE_V6_TO_V7_SQL,
  type MigrationStep
} from './schema'
import { MIGRATE_V7_TO_V8_STEPS } from './migrate-v7-to-v8'
import { MIGRATE_V8_TO_V9_STEPS } from './migrate-v8-to-v9'
import { MIGRATE_V9_TO_V10_STEPS } from './migrate-v9-to-v10'
import { MIGRATE_V10_TO_V11_STEPS } from './migrate-v10-to-v11'
import { MIGRATE_V11_TO_V12_STEPS } from './migrate-v11-to-v12'
import { MIGRATE_V12_TO_V13_STEPS } from './migrate-v12-to-v13'
import { MIGRATE_V13_TO_V14_STEPS } from './migrate-v13-to-v14'
import { MIGRATE_V14_TO_V15_STEPS } from './migrate-v14-to-v15'

/**
 * Every ledger shape this build can upgrade from, oldest first — a source, never the current stamp.
 * The current version is `LEDGER_SCHEMA_VERSION` and takes the "ready" path instead.
 */
export type UpgradeSource = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14

/**
 * The upgrade steps for each source version, applied in order. Every tier ends with the newest steps,
 * so no path can stop halfway; `[7]` exists only because a v7 ledger still has to gain the v8 objects
 * (pitfall: a whitelist without 7 makes every upgraded v7 file permanently unreadable). `[9]` is the
 * same fact one version later: a v9 file still has to gain the v10 table.
 */
export const MIGRATION_STEPS: Record<UpgradeSource, readonly MigrationStep[]> = {
  1: [
    { sql: MIGRATE_V1_TO_V2_SQL },
    { sql: MIGRATE_V2_TO_V3_SQL },
    { sql: MIGRATE_V3_TO_V4_SQL },
    { sql: MIGRATE_V4_TO_V5_SQL },
    { sql: MIGRATE_V5_TO_V6_SQL },
    MIGRATE_V6_TO_V7_SQL,
    ...MIGRATE_V7_TO_V8_STEPS,
    ...MIGRATE_V8_TO_V9_STEPS,
    ...MIGRATE_V9_TO_V10_STEPS,
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  2: [
    { sql: MIGRATE_V2_TO_V3_SQL },
    { sql: MIGRATE_V3_TO_V4_SQL },
    { sql: MIGRATE_V4_TO_V5_SQL },
    { sql: MIGRATE_V5_TO_V6_SQL },
    MIGRATE_V6_TO_V7_SQL,
    ...MIGRATE_V7_TO_V8_STEPS,
    ...MIGRATE_V8_TO_V9_STEPS,
    ...MIGRATE_V9_TO_V10_STEPS,
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  3: [
    { sql: MIGRATE_V3_TO_V4_SQL },
    { sql: MIGRATE_V4_TO_V5_SQL },
    { sql: MIGRATE_V5_TO_V6_SQL },
    MIGRATE_V6_TO_V7_SQL,
    ...MIGRATE_V7_TO_V8_STEPS,
    ...MIGRATE_V8_TO_V9_STEPS,
    ...MIGRATE_V9_TO_V10_STEPS,
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  4: [
    { sql: MIGRATE_V4_TO_V5_SQL },
    { sql: MIGRATE_V5_TO_V6_SQL },
    MIGRATE_V6_TO_V7_SQL,
    ...MIGRATE_V7_TO_V8_STEPS,
    ...MIGRATE_V8_TO_V9_STEPS,
    ...MIGRATE_V9_TO_V10_STEPS,
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  5: [
    { sql: MIGRATE_V5_TO_V6_SQL },
    MIGRATE_V6_TO_V7_SQL,
    ...MIGRATE_V7_TO_V8_STEPS,
    ...MIGRATE_V8_TO_V9_STEPS,
    ...MIGRATE_V9_TO_V10_STEPS,
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  6: [
    MIGRATE_V6_TO_V7_SQL,
    ...MIGRATE_V7_TO_V8_STEPS,
    ...MIGRATE_V8_TO_V9_STEPS,
    ...MIGRATE_V9_TO_V10_STEPS,
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  7: [
    ...MIGRATE_V7_TO_V8_STEPS,
    ...MIGRATE_V8_TO_V9_STEPS,
    ...MIGRATE_V9_TO_V10_STEPS,
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  8: [
    ...MIGRATE_V8_TO_V9_STEPS,
    ...MIGRATE_V9_TO_V10_STEPS,
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  9: [
    ...MIGRATE_V9_TO_V10_STEPS,
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  10: [
    ...MIGRATE_V10_TO_V11_STEPS,
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  11: [
    ...MIGRATE_V11_TO_V12_STEPS,
    ...MIGRATE_V12_TO_V13_STEPS,
    ...MIGRATE_V13_TO_V14_STEPS,
    ...MIGRATE_V14_TO_V15_STEPS
  ],
  12: [...MIGRATE_V12_TO_V13_STEPS, ...MIGRATE_V13_TO_V14_STEPS, ...MIGRATE_V14_TO_V15_STEPS],
  13: [...MIGRATE_V13_TO_V14_STEPS, ...MIGRATE_V14_TO_V15_STEPS],
  14: MIGRATE_V14_TO_V15_STEPS
}

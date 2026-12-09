/**
 * v13 -> v14: two additive tables plus one column on tasks (M5 §4.2). No existing row is rewritten;
 * a v13 ledger simply gains them. The column step carries `sql: ''` and lets `addMissingColumns`
 * probe first, so re-running against a half-migrated file is a no-op.
 */
import type { MigrationStep } from './schema'
import { V14_TABLE_DDL } from './schema-v14-tables'

export const MIGRATE_V13_TO_V14_STEPS: readonly MigrationStep[] = [
  { sql: V14_TABLE_DDL },
  {
    sql: '',
    columns: [
      { table: 'steward_tasks', column: 'source', type: 'TEXT', notNull: true, default: "''" }
    ]
  }
]

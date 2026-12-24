/**
 * v14 -> v15: one additive column on the suggestions table — the note a person leaves when they
 * dismiss (M5 §4.10, D-M5-11). No existing row is rewritten; a v14 ledger simply gains the column,
 * and every dismissal that predates it reads as the empty string. The step carries `sql: ''` and
 * lets `addMissingColumns` probe first, so re-running against a half-migrated file is a no-op.
 */
import type { MigrationStep } from './schema'

export const MIGRATE_V14_TO_V15_STEPS: readonly MigrationStep[] = [
  {
    sql: '',
    columns: [
      {
        table: 'steward_suggestions',
        column: 'resolutionNote',
        type: 'TEXT',
        notNull: true,
        default: "''"
      }
    ]
  }
]

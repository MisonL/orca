import type SyncDatabase from '../../sqlite/sync-database'
import { nextUpdatedAt } from './ledger-cursor'
import { requireRow } from './rows'
import type { ProjectEventInsert } from './store-inputs'

/**
 * The statement behind `insertProjectEventOnce`, reachable outside the class for the one caller that
 * runs inside a transaction of its own: the ledger migration writes its `migration-done` event in the
 * same transaction as the schema (design §6.3), so it cannot go through `runSerializedWrite`, which
 * would open a second `BEGIN IMMEDIATE` inside the first.
 */
export function insertProjectEventRow(
  db: SyncDatabase,
  input: ProjectEventInsert
): { inserted: boolean; id: number } {
  const { changes, lastInsertRowid } = db
    .prepare(
      `INSERT INTO steward_project_events (projectId, kind, payload, at, runId, taskId, dedupeKey, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (projectId, dedupeKey) WHERE dedupeKey IS NOT NULL DO NOTHING`
    )
    .run(
      input.projectId,
      input.kind,
      input.payload,
      input.at,
      input.runId ?? null,
      input.taskId ?? null,
      input.dedupeKey ?? null,
      // Taken before the INSERT: a deduped repeat leaves the cursor alone, so a write that changed
      // nothing does not make every client re-read (M4 §6.4).
      nextUpdatedAt(db)
    )
  if (Number(changes) === 1) {
    return { inserted: true, id: Number(lastInsertRowid) }
  }
  // Only a repeat of a non-NULL key gets here: a NULL key never conflicts (`NULL` never collides
  // in a unique index), so the SELECT below cannot be reached with one. Expected, not a bug.
  const existing = requireRow(
    db
      .prepare('SELECT id FROM steward_project_events WHERE projectId = ? AND dedupeKey = ?')
      .get(input.projectId, input.dedupeKey ?? null),
    `project event ${input.projectId}/${String(input.dedupeKey)}`
  )
  return { inserted: false, id: Number(existing.id) }
}

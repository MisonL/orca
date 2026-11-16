import {
  PROJECT_EVENT_COLUMNS,
  requireRow,
  toPermissionLevel,
  toStewardProject,
  toStewardProjectEvent
} from './rows'
import type SyncDatabase from '../../sqlite/sync-database'
import { nextUpdatedAt } from './ledger-cursor'
import type { ProjectEventInsert } from './store-inputs'
import { SerializedRunWriter } from './store-run-writes'
import type { StewardProject, StewardProjectEvent } from './types'

/**
 * The project half of the ledger API: the project list, permission changes and the project-level
 * event log. Split out of `store.ts` for the same reason `store-run-writes.ts` is: the API file
 * declares the shape, this file holds the statements, and the API class inherits both facets.
 *
 * It extends the run writer so a single inheritance chain reaches every writer from `store.ts`;
 * what lives here is only "project-level facts", never how a run moves through its states.
 */
export abstract class SerializedProjectWriter extends SerializedRunWriter {
  /** Every project, oldest first; the view groups runs under these. */
  listProjects(): StewardProject[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        `SELECT id, worktreeId, kind, permissionLevel, createdAt
           FROM steward_projects
          ORDER BY createdAt ASC, id ASC`
      )
      .all()
    return rows.map(toStewardProject)
  }

  /**
   * A project's events, oldest first. `limit` keeps only the most recent ones (still oldest first),
   * which is the same convention `listEvents` follows for a run.
   */
  listProjectEvents(projectId: string, limit?: number): StewardProjectEvent[] {
    this.assertOpen()
    const limitClause = limit === undefined ? '' : ' LIMIT ?'
    const statement = this.db.prepare(
      `SELECT ${PROJECT_EVENT_COLUMNS}
         FROM steward_project_events
        WHERE projectId = ?
        ORDER BY at DESC, id DESC${limitClause}`
    )
    // Read newest-first to make LIMIT mean "the most recent ones", then hand back ledger order.
    const rows = limit === undefined ? statement.all(projectId) : statement.all(projectId, limit)
    return rows.map(toStewardProjectEvent).toReversed()
  }

  /**
   * Record one project-level event with the payload the caller already serialized: the launch
   * failure write point uses this for `launch-failed`, whose payload must stay its own `{reason,
   * cause}` shape. `at` defaults to now. A card the router raises goes through
   * `appendProjectEventOnce` instead, which is the same write with a dedupe key.
   */
  appendProjectEvent(
    projectId: string,
    kind: StewardProjectEvent['kind'],
    payload: string,
    at?: number
  ): void {
    this.runSerializedWrite(() => {
      this.insertProjectEvent({ projectId, kind, payload, at: at ?? Date.now() })
    })
  }

  /**
   * Change a project's permission level and record the change as one `permission-changed` event in
   * the same transaction, with the level the row actually held as `from`. Idempotent: asking for the
   * level already stored touches neither the row nor the event log, so a re-applied setting never
   * fills the project's history with no-op entries.
   */
  setProjectPermission(
    projectId: string,
    level: StewardProject['permissionLevel'],
    now?: number
  ): void {
    this.runSerializedWrite(() => {
      const current = requireRow(
        this.db.prepare('SELECT permissionLevel FROM steward_projects WHERE id = ?').get(projectId),
        `project ${projectId}`
      )
      const from = toPermissionLevel(current.permissionLevel)
      if (from === level) {
        return
      }
      const at = now ?? Date.now()
      this.db
        .prepare('UPDATE steward_projects SET permissionLevel = ? WHERE id = ?')
        .run(level, projectId)
      this.insertProjectEvent({
        projectId,
        kind: 'permission-changed',
        payload: JSON.stringify({ from, to: level, actor: 'user' }),
        at
      })
    })
  }

  /** Leave a note for a project as one `note` event carrying the text the user wrote. */
  addProjectNote(projectId: string, text: string, now?: number): void {
    this.runSerializedWrite(() => {
      this.insertProjectEvent({
        projectId,
        kind: 'note',
        payload: JSON.stringify({ text }),
        at: now ?? Date.now()
      })
    })
  }

  /**
   * A row nobody has answered yet: the marker is set by `setProjectEventHandled`, never at insert.
   * Every write of the v8 dedupe columns goes through `insertProjectEventOnce`, so the key that
   * makes one card per thing has a single write path.
   */
  protected insertProjectEvent(input: ProjectEventInsert): void {
    this.insertProjectEventOnce(input)
  }

  /**
   * The deduplicated insert: at most one row per `(projectId, dedupeKey)` among non-NULL keys, and
   * no dedupe at all for a NULL key (`NULL` never collides in a unique index).
   *
   * The conflict target repeats the partial index's `WHERE dedupeKey IS NOT NULL` verbatim —
   * SQLite refuses an upsert whose target omits the predicate ("does not match any PRIMARY KEY or
   * UNIQUE constraint"), so the predicate is load-bearing, not decoration.
   *
   * Returns whether this call wrote a row, and the id of the row that now carries the key: a dropped
   * repeat answers with the card already there, not with a stale `lastInsertRowid`.
   */
  protected insertProjectEventOnce(input: ProjectEventInsert): { inserted: boolean; id: number } {
    return insertProjectEventRow(this.db, input)
  }
}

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

/**
 * The v9 control-plane reads and origin claims (M4 design §5.1 / §8.2, C-M4-15 / C-M4-23).
 *
 * These tables only exist at v9, which is why they live in their own file: an older ledger is opened
 * in transition mode and never handed a store (see `ledger-transition.ts`). The methods are narrow,
 * because the snapshot needs two booleans — not another projection of the whole ledger.
 */
import { SerializedLedgerWriter } from './serialized-writer'

export abstract class SerializedControlStateReader extends SerializedLedgerWriter {
  /** Whether a global pause is in effect for the day `midnight` starts. */
  isGloballyPaused(midnight: number): boolean {
    const row = this.db
      .prepare("SELECT value FROM steward_control_state WHERE key = 'global-paused-until'")
      .get()
    return row !== undefined && Number(row.value) > midnight
  }

  /** When a global pause ends, or null when none is set: the queue's retry time after a pause. */
  globalPauseUntil(): number | null {
    const row = this.db
      .prepare("SELECT value FROM steward_control_state WHERE key = 'global-paused-until'")
      .get()
    const until = row === undefined ? null : Number(row.value)
    return until !== null && Number.isFinite(until) ? until : null
  }

  /** Whether the project's own pause has not yet expired. */
  isProjectAutoPaused(projectId: string, now: number): boolean {
    const row = this.db
      .prepare('SELECT autoPausedUntil FROM steward_projects WHERE id = ?')
      .get(projectId)
    const until = row === undefined ? null : Number(row.autoPausedUntil)
    return until !== null && Number.isFinite(until) && until > now
  }

  /**
   * Whether another task already owns this external object. The origin-claims table's primary key
   * makes the *write* the atomic claim; this is only what the rule reads before deciding.
   */
  hasOriginClaim(projectId: string, originKey: string): boolean {
    return (
      this.db
        .prepare(
          'SELECT decisionId FROM steward_origin_claims WHERE projectId = ? AND originKey = ?'
        )
        .get(projectId, originKey) !== undefined
    )
  }

  /**
   * The task that holds the object's claim, read through the claim's decision — the task an event
   * merged into (§5.1). Null when nobody holds it (or the holder produced no run).
   */
  originClaimHolder(projectId: string, originKey: string): string | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT r.taskId
           FROM steward_origin_claims c
           JOIN steward_events e
             ON e.kind = 'started'
            AND CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.decisionId') END
                = c.decisionId
           JOIN steward_runs r ON r.id = e.runId
          WHERE c.projectId = ? AND c.originKey = ?
          ORDER BY r.startedAt DESC, r.id DESC
          LIMIT 1`
      )
      .get(projectId, originKey)
    return row === undefined ? null : String(row.taskId)
  }
}

/**
 * The writes behind `steward.control` (M4 §8.2, C-M4-23). They live on the same class that reads
 * these facts, so the snapshot's pause answer and the person's pause write can never disagree about
 * a key name or a column. `null` clears: a resume is the absence of the row/column, not a past time.
 */
export abstract class SerializedControlStateWriter extends SerializedControlStateReader {
  /** The global pause: one control-state row, written by the lease holder on a person's command. */
  setGlobalPauseUntil(until: number | null, now: number): void {
    this.runSerializedWrite(() => {
      if (until === null) {
        this.db.prepare("DELETE FROM steward_control_state WHERE key = 'global-paused-until'").run()
        return
      }
      this.db
        .prepare(
          `INSERT INTO steward_control_state (key, value, at) VALUES ('global-paused-until', ?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, at = excluded.at`
        )
        .run(String(until), now)
    })
  }

  /** A project's pause: the two columns the project row already has for exactly this. */
  setProjectAutoPauseUntil(projectId: string, until: number | null, reason: string | null): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare(
          'UPDATE steward_projects SET autoPausedUntil = ?, autoPausedReason = ? WHERE id = ?'
        )
        .run(until, reason, projectId)
    })
  }
}

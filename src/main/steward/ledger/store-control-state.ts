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
}

import { isStewardRouterRule, type RouterRule } from '../../../shared/steward-m3-types'
import { cardTargetId, toNullableString, toRouterRule } from './router-rows'
import { requireRow } from './rows'
import { SerializedRouterRunReader } from './store-router-run-reads'

/**
 * The veto surface of the router writes (design §2.4): "do not run this rule for this task". A veto
 * is what a person's `reject-dispatch` leaves behind, so the two writes that create one — the answer
 * and the override row — are kept together, one step below the dispatch writer on the same chain.
 */
export abstract class SerializedRouterOverrideWriter extends SerializedRouterRunReader {
  /** Veto one rule for one task (or, with no task, for the whole project). Returns the override id. */
  appendOverride(input: { projectId: string; rule: RouterRule; taskId: string | null }): number {
    return this.runSerializedWrite(() => this.insertOverride(input))
  }

  /**
   * "Reject this dispatch": the veto and the answer that asked for it, in one commit. A person's
   * answer writes the `human-action` event, the card's handled marker and the override together —
   * two calls would leave a crash window with a veto whose card still asks (design §2.4).
   */
  rejectOnce(input: {
    projectId: string
    rule: RouterRule
    taskId: string | null
    eventId: number
  }): number {
    return this.runSerializedWrite(() => {
      const overrideId = this.insertOverride(input)
      this.recordRejection(input.eventId)
      return overrideId
    })
  }

  /**
   * The answer half of `rejectOnce`, in the caller's transaction: the card must exist and be
   * unanswered, it closes, and — like every answer about a run — a `human-action` event lands on the
   * run it was about.
   *
   * The handled check is the same one `answerPending` makes, for the same reason: a stale click on a
   * card someone already answered must not write a veto that silently stops every later automatic
   * dispatch of the task.
   */
  private recordRejection(eventId: number): void {
    const card = requireRow(
      this.db
        .prepare('SELECT runId, handledAt FROM steward_project_events WHERE id = ?')
        .get(eventId),
      `event ${eventId}`
    )
    if (card.handledAt !== null && card.handledAt !== undefined) {
      throw new Error(
        `steward ledger refuses action reject-dispatch for event ${eventId}: the card has already been answered`
      )
    }
    const at = Date.now()
    const runId = toNullableString(card.runId)
    if (runId !== null) {
      this.insertEvent({
        runId,
        kind: 'human-action',
        payload: JSON.stringify({ action: 'reject-dispatch', targetId: cardTargetId(eventId) }),
        at
      })
    }
    // The same marker write `setProjectEventHandled` makes, in this transaction: calling that
    // wrapper here would open a second one, which the ledger refuses by design.
    this.setHandledColumn('steward_project_events', eventId, true, at)
  }

  /** The veto row itself; callers own the transaction it lands in. */
  private insertOverride(input: {
    projectId: string
    rule: RouterRule
    taskId: string | null
  }): number {
    if (!isStewardRouterRule(input.rule)) {
      throw new Error(`steward ledger refuses rule ${String(input.rule)}: not a router rule`)
    }
    const { lastInsertRowid } = this.db
      .prepare(
        'INSERT INTO steward_router_overrides (projectId, rule, taskId, createdAt) VALUES (?, ?, ?, ?)'
      )
      .run(input.projectId, input.rule, input.taskId, Date.now())
    return Number(lastInsertRowid)
  }

  /** A project's overrides, oldest first: the rules `evaluate` must not apply automatically. */
  listOverrides(projectId: string): { id: number; rule: RouterRule; taskId: string | null }[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        'SELECT id, rule, taskId FROM steward_router_overrides WHERE projectId = ? ORDER BY id ASC'
      )
      .all(projectId)
    return rows.map((row) => ({
      id: Number(row.id),
      // A veto this build cannot interpret would silently never apply, so it is reported instead.
      rule: toRouterRule(row.rule),
      taskId: row.taskId === null || row.taskId === undefined ? null : String(row.taskId)
    }))
  }

  /** Take a veto back. Removing an id the ledger does not hold is a no-op. */
  removeOverride(id: number): void {
    this.runSerializedWrite(() => {
      this.db.prepare('DELETE FROM steward_router_overrides WHERE id = ?').run(id)
    })
  }
}

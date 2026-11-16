import { nextUpdatedAt } from './ledger-cursor'
import { PROJECT_EVENT_COLUMNS, requireRow, toStewardProjectEvent } from './rows'
import { SerializedProjectWriter } from './store-project'
import type { StewardProjectEvent } from './types'

/**
 * The decision marker (schema v7): the record of a person having looked at something that needs one.
 *
 * It is deliberately *not* a run-state change. `needs-human` is terminal because reviving it would
 * put the run back on the automatic recovery queue the person never authorised, so "I have seen
 * this" gets its own nullable column and the state is left exactly as the ledger recorded it.
 *
 * A run's answer also appends one `human-action` event — the acknowledgement is a thing that
 * happened, and the run's history should say who answered and whether they took it back. A
 * project-level event does not: R6's argument that all three project-event payloads are
 * non-sensitive by construction depends on there being no fourth shape, so the marker column alone
 * carries the answer.
 */
export abstract class SerializedDecisionWriter extends SerializedProjectWriter {
  /**
   * One project-level event by id, or null when there is none. The IPC handler reads it before
   * answering, so an unknown id becomes `steward_event_not_found` rather than a thrown store error.
   */
  getProjectEvent(eventId: number): StewardProjectEvent | null {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT ${PROJECT_EVENT_COLUMNS} FROM steward_project_events WHERE id = ?`)
      .get(eventId)
    return row ? toStewardProjectEvent(row) : null
  }

  /**
   * Record that a person has looked at a run (or has not, when taking an acknowledgement back).
   * Idempotent: the marker already holding the asked-for value writes neither the column nor the
   * event, so a second click cannot fill the run's history with citations.
   */
  setRunHandled(runId: string, handled: boolean, now?: number): void {
    this.runSerializedWrite(() => {
      if (!this.setHandledColumn('steward_runs', runId, handled, now)) {
        return
      }
      this.insertEvent({
        runId,
        kind: 'human-action',
        payload: JSON.stringify({ action: handled ? 'acknowledge' : 'resume' }),
        at: now ?? Date.now()
      })
    })
  }

  /**
   * Record that a person has looked at one project-level event. Same idempotence; no event is
   * appended, by construction (see this file's header). Unknown ids are refused rather than
   * silently accepted, so the caller can answer "no such event" instead of a fake success.
   */
  setProjectEventHandled(eventId: number, handled: boolean, now?: number): void {
    this.runSerializedWrite(() => {
      this.setHandledColumn('steward_project_events', eventId, handled, now)
    })
  }

  /**
   * The shared updater: report a missing row, skip a no-op, otherwise write the marker. One
   * prepared statement, so both writers cannot drift apart on what "already handled" means.
   */
  /** The shared marker update; protected so a composite write can set it in its own commit. */
  protected setHandledColumn(
    table: 'steward_runs' | 'steward_project_events',
    key: string | number,
    handled: boolean,
    now?: number
  ): boolean {
    const row = requireRow(
      this.db.prepare(`SELECT handledAt FROM ${table} WHERE id = ?`).get(key),
      `${table === 'steward_runs' ? 'run' : 'event'} ${key}`
    )
    if ((row.handledAt !== null) === handled) {
      return false
    }
    // A handled marker is a rewrite the remote cursor must see (§6.4); runs carry no cursor of their
    // own in M4, so only the project-event table is stamped.
    const stamp = table === 'steward_project_events' ? nextUpdatedAt(this.db) : null
    this.db
      .prepare(
        table === 'steward_project_events'
          ? `UPDATE ${table} SET handledAt = ?, updatedAt = ? WHERE id = ?`
          : `UPDATE ${table} SET handledAt = ? WHERE id = ?`
      )
      .run(...(handled ? [now ?? Date.now()] : [null]), ...(stamp === null ? [] : [stamp]), key)
    return true
  }
}

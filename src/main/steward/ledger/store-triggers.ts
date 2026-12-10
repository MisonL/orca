import { SerializedRouterDecisionWriter } from './store-router-decisions'
import { reclaimOrphanOriginClaims } from './dispatch-origin-claims'
import type { ExternalEventState, SkipReason } from '../triggers/trigger-model'

/**
 * The triggers table (M4 §5.1, C-M4-1): **every** external event is written here, including the ones
 * that were skipped, so "what arrived last night and why did nothing run" is a lookup. The row is
 * also the dedupe record: `externalId` is UNIQUE, so a replayed delivery changes nothing, and the
 * answer says which one it was.
 *
 * Nothing here decides whether to dispatch; it records what the engine concluded.
 */

/** One external event as the ledger keeps it. */
export type StewardTriggerRow = {
  id: string
  projectId: string
  source: string
  externalId: string
  originKey: string
  summary: string
  state: ExternalEventState['kind']
  skipReason: SkipReason | null
  at: number
}

/** What recording one event answered: a fresh row, or the one an earlier delivery already wrote. */
export type RecordTriggerResult =
  | { recorded: true; id: string }
  | { recorded: false; id: string; state: ExternalEventState['kind'] }

/** The trigger surface the ledger API exposes (v9, §5.1): every event recorded, one row per object. */
export type StewardTriggerStore = {
  hasOriginClaim(projectId: string, originKey: string): boolean
  /** The task holding the object's claim: the task an event merged into (§5.1). */
  originClaimHolder(projectId: string, originKey: string): string | null
  /** Record one external event; a repeat `externalId` answers the row already there. */
  recordTrigger(input: RecordTriggerInput): RecordTriggerResult
  /** The triggers of one origin, oldest first; and one event by its external id, or null. */
  listTriggersByOrigin(projectId: string, originKey: string): StewardTriggerRow[]
  getTrigger(externalId: string): StewardTriggerRow | null
  /** Mark an admitted event as merged into an in-flight task (M4 §5.1): the event's own fate, kept
   * where the ledger answers "what arrived last night and why did nothing run" (C-M4-1). Only an
   * `accepted` row moves — a skipped event keeps the reason it was skipped for.
   */
  markTriggerMerged(externalId: string): boolean
  /** Turn a durably recorded `delivery-pending` row into `accepted` after the router took it. */
  markTriggerDelivered(externalId: string): boolean
  /** Rows recorded but not yet handed to the router, oldest first (boot/recovery sweep). */
  listUndeliveredTriggers(source?: string): StewardTriggerRow[]
  /** Close one source's unresolved deliveries older than `before` as skipped/expired (§4.1 hygiene). */
  expireStaleDeliveries(source: string, before: number): number
  /** Reclaim claims whose work died with the process (§5.1), older than `cutoff`. */
  reclaimOriginClaims(cutoff: number): number
  /**
   * The external object a task works on, or null when it has none: read from the decision that first
   * dispatched it, whose trigger row names the event's origin. This is how a retry re-claims its
   * object even after the ending released the previous claim (§5.1, NSF-4).
   */
  originKeyOfTask(taskId: string): string | null
  setGlobalPauseUntil(until: number | null, now: number): void
  /** §8.2's persisted audit for a control action that belongs to no project (global pause/resume). */
  appendControlAudit(entry: { what: string; why: string; who: string }, now: number): void
  setProjectAutoPauseUntil(projectId: string, until: number | null, reason: string | null): void
}

const TRIGGER_COLUMNS =
  'id, projectId, source, externalId, originKey, summary, state, skipReason, at'

export type RecordTriggerInput = {
  id: string
  projectId: string
  source: string
  externalId: string
  originKey: string
  summary: string
  state: ExternalEventState
  at: number
}

export abstract class SerializedTriggerWriter extends SerializedRouterDecisionWriter {
  /**
   * Record one external event. A repeat of an `externalId` the ledger already holds is not written
   * again and the caller learns the earlier row's state: one delivery, one row, whichever poller got
   * there first.
   */
  recordTrigger(input: RecordTriggerInput): RecordTriggerResult {
    return this.runSerializedWrite(() => this.insertTrigger(input))
  }

  /** The insert half, for composites that must add their own rows in the same transaction. */
  protected insertTrigger(input: RecordTriggerInput): RecordTriggerResult {
    {
      const state = input.state.kind
      const skipReason = input.state.kind === 'skipped' ? input.state.reason : null
      const { changes } = this.db
        .prepare(
          `INSERT INTO steward_triggers (id, projectId, source, externalId, originKey, summary, state, skipReason, at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (externalId) DO NOTHING`
        )
        .run(
          input.id,
          input.projectId,
          input.source,
          input.externalId,
          input.originKey,
          input.summary,
          state,
          skipReason,
          input.at
        )
      if (Number(changes) === 1) {
        return { recorded: true, id: input.id }
      }
      const existing = this.db
        .prepare('SELECT id, state FROM steward_triggers WHERE externalId = ?')
        .get(input.externalId)
      // A conflict on an id we then cannot find is not a duplicate — it is a broken ledger.
      const row = existing as { id: string; state: string } | undefined
      if (row === undefined) {
        throw new Error(`steward ledger holds no trigger ${input.externalId} after a conflict`)
      }
      return { recorded: false, id: row.id, state: row.state as ExternalEventState['kind'] }
    }
  }

  /** The triggers of one origin, oldest first — what "is a task already working on this?" reads. */
  listTriggersByOrigin(projectId: string, originKey: string): StewardTriggerRow[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        `SELECT ${TRIGGER_COLUMNS} FROM steward_triggers
          WHERE projectId = ? AND originKey = ? ORDER BY at ASC, id ASC`
      )
      .all(projectId, originKey)
    return rows.map(toTriggerRow)
  }

  /** One event by its external id, or null. */
  getTrigger(externalId: string): StewardTriggerRow | null {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT ${TRIGGER_COLUMNS} FROM steward_triggers WHERE externalId = ?`)
      .get(externalId)
    return row === undefined ? null : toTriggerRow(row)
  }

  /**
   * The event's fate changed from `accepted` to `merged` (§5.1): the router found the object already
   * worked on, and the event joined that task instead of starting one. `false` means there was no
   * admitted row to move — a skipped event, or a delivery this ledger never recorded.
   */
  markTriggerMerged(externalId: string): boolean {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          "UPDATE steward_triggers SET state = 'merged' WHERE externalId = ? AND state = 'accepted'"
        )
        .run(externalId)
      return Number(changes) === 1
    })
  }

  markTriggerDelivered(externalId: string): boolean {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          "UPDATE steward_triggers SET state = 'accepted' WHERE externalId = ? AND state = 'delivery-pending'"
        )
        .run(externalId)
      return Number(changes) === 1
    })
  }

  listUndeliveredTriggers(source?: string): StewardTriggerRow[] {
    this.assertOpen()
    const sql =
      source === undefined
        ? `SELECT ${TRIGGER_COLUMNS} FROM steward_triggers WHERE state = 'delivery-pending' ORDER BY at ASC, id ASC`
        : `SELECT ${TRIGGER_COLUMNS} FROM steward_triggers WHERE state = 'delivery-pending' AND source = ? ORDER BY at ASC, id ASC`
    const rows =
      source === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(source)
    return rows.map(toTriggerRow)
  }

  /**
   * Close the deliveries of one source that never resolved before `before` (M5 §4.1 hygiene): a
   * slot that outlived its day is never replayed, so its `delivery-pending` row would otherwise sit
   * in the ledger for ever claiming a handoff is still on its way.
   */
  expireStaleDeliveries(source: string, before: number): number {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          "UPDATE steward_triggers SET state = 'skipped', skipReason = 'expired' WHERE source = ? AND state = 'delivery-pending' AND at < ?"
        )
        .run(source, before)
      return Number(changes)
    })
  }

  /** Reclaim the claims a dead process left behind (§5.1「崩溃后孤儿占位」). */
  reclaimOriginClaims(cutoff: number): number {
    return this.runSerializedWrite(() => reclaimOrphanOriginClaims(this.db, cutoff))
  }

  /**
   * The object a task works on, read from the decision that dispatched it: an `external-task`
   * decision's produced dispatch names the task, and its trigger is the event, which names the
   * object. Null for a task a message or a tick created.
   */
  originKeyOfTask(taskId: string): string | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT triggerJson FROM steward_decisions
          WHERE rule = 'external-task' AND triggerJson IS NOT NULL
            -- Lazy on purpose: producedJson is free-form, and a row that does not parse must be
            -- skipped rather than turn this lookup into a malformed-JSON error.
            AND CASE
                  WHEN json_valid(producedJson)
                  THEN json_extract(producedJson, '$.dispatch.taskId')
                END = ?
          ORDER BY id ASC LIMIT 1`
      )
      .get(taskId)
    if (row === undefined) {
      return null
    }
    try {
      const originKey = (JSON.parse(String(row.triggerJson)) as { originKey?: unknown }).originKey
      return typeof originKey === 'string' && originKey !== '' ? originKey : null
    } catch {
      return null
    }
  }
}

function toTriggerRow(row: Record<string, unknown>): StewardTriggerRow {
  return {
    id: String(row.id),
    projectId: String(row.projectId),
    source: String(row.source),
    externalId: String(row.externalId),
    originKey: String(row.originKey),
    summary: String(row.summary),
    state: String(row.state) as StewardTriggerRow['state'],
    skipReason: row.skipReason === null ? null : (String(row.skipReason) as SkipReason),
    at: Number(row.at)
  }
}

import { SerializedRouterDecisionWriter } from './store-router-decisions'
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
  /** Record one external event; a repeat `externalId` answers the row already there. */
  recordTrigger(input: RecordTriggerInput): RecordTriggerResult
  /** The triggers of one origin, oldest first; and one event by its external id, or null. */
  listTriggersByOrigin(projectId: string, originKey: string): StewardTriggerRow[]
  getTrigger(externalId: string): StewardTriggerRow | null
  setGlobalPauseUntil(until: number | null, now: number): void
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
    return this.runSerializedWrite(() => {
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
    })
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

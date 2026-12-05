/**
 * The IM reply sidecar (M4 §5.3, 7H): `externalId -> where a human answer is written back`.
 *
 * It is separate from `steward_triggers` because the two have different lifetimes: the trigger is a
 * permanent record of what arrived, while a callback URL is consumed once and a chat target expires
 * with its platform window. Keeping the target here also keeps one-time URLs out of every trigger
 * read and RPC payload.
 */
import {
  SerializedTriggerWriter,
  type RecordTriggerInput,
  type RecordTriggerResult
} from './store-triggers'

export type StewardImReply = {
  externalId: string
  projectId: string
  source: string
  /** `JSON.stringify(ImReplyTarget)`; the ledger never interprets it. */
  targetJson: string
  createdAt: number
  expiresAt: number | null
  consumedAt: number | null
}

/**
 * How long a spent (consumed) or expired reply target stays in the sidecar after it can no longer
 * send anything. Long on purpose: a row with no expiry is the only record of where a late answer
 * can still go, so retention only ever deletes what is provably unusable, and late. The retune knob.
 */
export const IM_REPLY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

export type SaveImReplyInput = {
  externalId: string
  projectId: string
  source: string
  targetJson: string
  createdAt: number
  expiresAt: number | null
}

export type StewardImReplyStore = {
  /** Insert or replace one event's target; a replay keeps any earlier consumption. */
  saveImReply(input: SaveImReplyInput): void
  /**
   * The trigger row and its reply target in one transaction: an accepted event must never exist
   * without the target it was accepted with, even if the process dies between the two.
   */
  recordImTrigger(input: RecordTriggerInput, reply: SaveImReplyInput | null): RecordTriggerResult
  getImReply(externalId: string): StewardImReply | null
  /** Mark a one-time target used; false when it was already used or has expired. */
  consumeImReply(externalId: string, now: number): boolean
  /**
   * Delete reply targets that are spent or long expired (see `IM_REPLY_RETENTION_MS`); returns how
   * many rows were removed. Writers also run this opportunistically, so nothing needs a scheduler.
   */
  pruneImReplies(now: number): number
}

const REPLY_COLUMNS = 'externalId, projectId, source, targetJson, createdAt, expiresAt, consumedAt'

export abstract class SerializedImReplyWriter extends SerializedTriggerWriter {
  saveImReply(input: SaveImReplyInput): void {
    this.runSerializedWrite(() => this.upsertImReply(input))
  }

  recordImTrigger(input: RecordTriggerInput, reply: SaveImReplyInput | null): RecordTriggerResult {
    return this.runSerializedWrite(() => {
      const result = this.insertTrigger(input)
      if (result.recorded && reply !== null) {
        this.upsertImReply(reply)
      }
      return result
    })
  }

  pruneImReplies(now: number): number {
    return this.runSerializedWrite(() => this.pruneImRepliesSerialized(now))
  }

  /** The caller already holds the write lock (`upsertImReply` calls this inside its own write). */
  private pruneImRepliesSerialized(now: number): number {
    const cutoff = now - IM_REPLY_RETENTION_MS
    const { changes } = this.db
      .prepare(
        `DELETE FROM steward_im_replies
          WHERE (consumedAt IS NOT NULL AND consumedAt < ?)
             OR (expiresAt IS NOT NULL AND expiresAt < ?)`
      )
      .run(cutoff, cutoff)
    return Number(changes)
  }

  protected upsertImReply(input: SaveImReplyInput): void {
    {
      // One row per accepted IM event with no other reaper in the repo: prune spent and
      // long-expired targets on every save so the sidecar stays bounded without a scheduler.
      this.pruneImRepliesSerialized(input.createdAt)
      this.db
        .prepare(
          `INSERT INTO steward_im_replies (${REPLY_COLUMNS})
             VALUES (?, ?, ?, ?, ?, ?, NULL)
             ON CONFLICT (externalId) DO UPDATE SET
               projectId = excluded.projectId,
               source = excluded.source,
               targetJson = excluded.targetJson,
               createdAt = excluded.createdAt,
               expiresAt = excluded.expiresAt`
        )
        .run(
          input.externalId,
          input.projectId,
          input.source,
          input.targetJson,
          input.createdAt,
          input.expiresAt
        )
    }
  }

  getImReply(externalId: string): StewardImReply | null {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT ${REPLY_COLUMNS} FROM steward_im_replies WHERE externalId = ?`)
      .get(externalId)
    return row === undefined ? null : toImReply(row)
  }

  consumeImReply(externalId: string, now: number): boolean {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE steward_im_replies
              SET consumedAt = ?
            WHERE externalId = ?
              AND consumedAt IS NULL
              AND (expiresAt IS NULL OR expiresAt > ?)`
        )
        .run(now, externalId, now)
      return Number(changes) === 1
    })
  }
}

function toImReply(row: Record<string, unknown>): StewardImReply {
  return {
    externalId: String(row.externalId),
    projectId: String(row.projectId),
    source: String(row.source),
    targetJson: String(row.targetJson),
    createdAt: Number(row.createdAt),
    expiresAt: row.expiresAt === null ? null : Number(row.expiresAt),
    consumedAt: row.consumedAt === null ? null : Number(row.consumedAt)
  }
}

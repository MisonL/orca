import { SerializedTriggerWriter } from './store-triggers'

/**
 * Materialised schedule occurrences (M4 §5.4): a schedule's future is written down as concrete
 * instants, so an upgrade that changes how a dialect is read cannot silently move times that were
 * already promised. `(scheduleId, at)` is UNIQUE: rolling the window again after a restart writes
 * nothing for minutes already in the table.
 *
 * Occurrence state (design §5.4 三态): `pinned` (a person chose the old times, keep rolling with the
 * frozen parser), `current` (a person chose the new times), `pending` (nobody has answered — the
 * already-written occurrences still fire, and rolling stops).
 */

/**
 * `pending`/`current`/`pinned` are the person's answer to a semantics change; `fired` is the one
 * state that is not an answer at all — the instant happened. A person's answer must never stop a
 * schedule from firing (§5.4: "已物化的照常触发"), so the due check looks at `fired` alone.
 */
export type OccurrenceState = 'pending' | 'current' | 'pinned' | 'fired'

export type StewardOccurrence = {
  id: string
  scheduleId: string
  projectId: string
  at: number
  state: OccurrenceState
}

/** What one roll wrote: how many rows were new, and the last one it knows about. */
export type RollResult = { inserted: number; lastAt: number | null }

/** The occurrence surface the ledger API exposes (v9, §5.4). */
export type StewardOccurrenceStore = {
  /** Write a schedule's 30-day window; repeats are skipped. */
  rollOccurrences(
    projectId: string,
    occurrences: readonly { scheduleId: string; at: number }[]
  ): RollResult
  listOccurrences(scheduleId: string): StewardOccurrence[]
  dueOccurrence(scheduleId: string, now: number): StewardOccurrence | null
  markOccurrencesCurrent(scheduleId: string): number
  markOccurrencesPinned(scheduleId: string): number
  /** The one write that consumes a due instant: one scheduler tick's `dueOccurrence` + mark, atomically. */
  takeDueOccurrence(scheduleId: string, now: number): StewardOccurrence | null
}

const OCCURRENCE_COLUMNS = 'id, scheduleId, projectId, at, state'

export abstract class SerializedOccurrenceWriter extends SerializedTriggerWriter {
  /**
   * Write one schedule's 30-day window. A repeat of an instant already stored is skipped, so a
   * restart re-rolls harmlessly; the first write wins over later ones for the same minute.
   */
  rollOccurrences(
    projectId: string,
    occurrences: readonly { scheduleId: string; at: number }[]
  ): RollResult {
    return this.runSerializedWrite(() => {
      const insert = this.db.prepare(
        `INSERT INTO steward_schedule_occurrences (id, scheduleId, projectId, at, state)
           VALUES (?, ?, ?, ?, 'pending')
           ON CONFLICT (scheduleId, at) DO NOTHING`
      )
      let inserted = 0
      for (const occurrence of occurrences) {
        const changes = insert.run(
          `occ:${occurrence.scheduleId}:${String(occurrence.at)}`,
          occurrence.scheduleId,
          projectId,
          occurrence.at
        ).changes
        inserted += Number(changes)
      }
      const last = this.db
        .prepare('SELECT MAX(at) AS lastAt FROM steward_schedule_occurrences WHERE scheduleId = ?')
        .get(occurrences[0]?.scheduleId ?? '')
      return {
        inserted,
        lastAt: last?.lastAt === null || last === undefined ? null : Number(last.lastAt)
      }
    })
  }

  /** One schedule's occurrences, oldest first. */
  listOccurrences(scheduleId: string): StewardOccurrence[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        `SELECT ${OCCURRENCE_COLUMNS} FROM steward_schedule_occurrences
          WHERE scheduleId = ? ORDER BY at ASC`
      )
      .all(scheduleId)
    return rows.map(toOccurrence)
  }

  /**
   * The oldest occurrence of this schedule that is due at or before `now` and has not fired.
   *
   * "Not fired" is the only filter: a person's answer (`current`, `pinned`) says which reading
   * produced an instant, never whether it happens. §5.4: 已物化的照常触发 — an answered schedule
   * keeps firing, and 选「按旧时点」 must not silently stop the timer.
   */
  dueOccurrence(scheduleId: string, now: number): StewardOccurrence | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT ${OCCURRENCE_COLUMNS} FROM steward_schedule_occurrences
          WHERE scheduleId = ? AND state <> 'fired' AND at <= ?
          ORDER BY at ASC LIMIT 1`
      )
      .get(scheduleId, now)
    return row === undefined ? null : toOccurrence(row)
  }

  /**
   * Mark every pending occurrence of a schedule as `current`: a person answered "use the new
   * semantics", so the future is the new parser's — the rows already written stay, and their state
   * says which reading produced them.
   */
  markOccurrencesCurrent(scheduleId: string): number {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE steward_schedule_occurrences SET state = 'current'
            WHERE scheduleId = ? AND state = 'pending'`
        )
        .run(scheduleId)
      return Number(changes)
    })
  }

  /**
   * Consume one due occurrence: the oldest instant at or before `now` that has not fired, marked
   * `fired` in the same transaction as the read. `dueOccurrence` alone answers the same instant on
   * every call until something marks it, so a scheduler that read then marked would fire a minute
   * twice across a restart — and two schedulers would both fire it. The read and the mark share one
   * write, so whoever takes it first (this table's row lock) is the only one who gets it.
   */
  takeDueOccurrence(scheduleId: string, now: number): StewardOccurrence | null {
    return this.runSerializedWrite(() => {
      const due = this.dueOccurrence(scheduleId, now)
      if (due === null) {
        return null
      }
      this.db
        .prepare(
          "UPDATE steward_schedule_occurrences SET state = 'fired' WHERE id = ? AND state <> 'fired'"
        )
        .run(due.id)
      return due
    })
  }

  /** The same, for "keep the old times": nothing changes on disk, but the answer is recorded. */
  markOccurrencesPinned(scheduleId: string): number {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE steward_schedule_occurrences SET state = 'pinned'
            WHERE scheduleId = ? AND state = 'pending'`
        )
        .run(scheduleId)
      return Number(changes)
    })
  }
}

function toOccurrence(row: Record<string, unknown>): StewardOccurrence {
  return {
    id: String(row.id),
    scheduleId: String(row.scheduleId),
    projectId: String(row.projectId),
    at: Number(row.at),
    state: String(row.state) as OccurrenceState
  }
}

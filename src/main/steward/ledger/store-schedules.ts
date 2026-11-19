/**
 * Schedules (M4 §5.4): the row a timer keeps, and the two facts that make an upgrade safe to land
 * under a person's future — `parserVersion` (which dialect reading wrote this row) and
 * `materializedUntil` (how far ahead its instants are already written down).
 *
 * The occurrences themselves live in `steward_schedule_occurrences`, next to this row's id, so a
 * schedule and its materialised future are always read in one place.
 *
 * `semanticsPinned` is the person's answer when a new parser would move the times: `'pinned'` keeps
 * the old readings (rolling continues with the frozen parser), `'current'` accepts the new ones, and
 * NULL means nobody has answered — rolling stops, the instants already written still fire, and the
 * end of the window raises the card that asks. Storing the answer on the row (rather than only on the
 * occurrences) is what makes "no answer" survive a restart as "no answer".
 */
import { randomUUID } from 'node:crypto'
import { SerializedRunCostWriter } from './store-run-costs'

export type ScheduleSemantics = 'pinned' | 'current'

export type StewardSchedule = {
  id: string
  projectId: string
  /** The timer text exactly as the person wrote it (cron or restricted RRULE), re-read every roll. */
  rrule: string
  /** What the timer produces, shown on its cards and used as the request the plan is drafted from. */
  text: string
  /** The dialect reading that produced the materialised instants (design §5.4). */
  parserVersion: number
  enabled: boolean
  nextAt: number | null
  materializedUntil: number | null
  semanticsPinned: ScheduleSemantics | null
  createdAt: number
}

/** The schedule surface the ledger API exposes (v10, §5.4). */
export type StewardScheduleStore = {
  insertSchedule(input: ScheduleInsertInput): StewardSchedule
  listSchedules(projectId?: string): StewardSchedule[]
  getSchedule(id: string): StewardSchedule | null
  setScheduleEnabled(id: string, enabled: boolean): void
  /** Record a person's answer and, for `current`, say which parser version the answer was about. */
  answerScheduleSemantics(id: string, answer: ScheduleSemantics, parserVersion: number): void
  /** Record the parser version whose readings this row now carries, without claiming an answer. */
  adoptScheduleParserVersion(id: string, parserVersion: number): void
  /** Move the materialisation frontier after a roll; `null` keeps the previous one. */
  advanceScheduleWindow(id: string, input: ScheduleWindowAdvance): void
}

export type ScheduleInsertInput = {
  id?: string
  projectId: string
  rrule: string
  text: string
  parserVersion: number
  /** The first instant this schedule is expected to fire, when one has been computed already. */
  nextAt: number | null
  /** How far its future is materialised; `null` means "never rolled", not "rolled to epoch". */
  materializedUntil: number | null
  createdAt: number
}

export type ScheduleWindowAdvance = {
  nextAt: number | null
  materializedUntil: number | null
}

const SCHEDULE_COLUMNS =
  'id, projectId, rrule, text, parserVersion, enabled, nextAt, materializedUntil, semanticsPinned, createdAt'

export abstract class SerializedScheduleWriter extends SerializedRunCostWriter {
  insertSchedule(input: ScheduleInsertInput): StewardSchedule {
    return this.runSerializedWrite(() => {
      const schedule: StewardSchedule = {
        id: input.id ?? randomUUID(),
        projectId: input.projectId,
        rrule: input.rrule,
        text: input.text,
        parserVersion: input.parserVersion,
        enabled: true,
        nextAt: input.nextAt,
        materializedUntil: input.materializedUntil,
        semanticsPinned: null,
        createdAt: input.createdAt
      }
      this.db
        .prepare(
          `INSERT INTO steward_schedules (${SCHEDULE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          schedule.id,
          schedule.projectId,
          schedule.rrule,
          schedule.text,
          schedule.parserVersion,
          schedule.enabled ? 1 : 0,
          schedule.nextAt,
          schedule.materializedUntil,
          schedule.semanticsPinned,
          schedule.createdAt
        )
      return schedule
    })
  }

  /** Every schedule, or one project's, oldest first: a person's list, and the scheduler's input. */
  listSchedules(projectId?: string): StewardSchedule[] {
    this.assertOpen()
    const rows =
      projectId === undefined
        ? this.db
            .prepare(
              `SELECT ${SCHEDULE_COLUMNS} FROM steward_schedules ORDER BY createdAt ASC, id ASC`
            )
            .all()
        : this.db
            .prepare(
              `SELECT ${SCHEDULE_COLUMNS} FROM steward_schedules
                WHERE projectId = ? ORDER BY createdAt ASC, id ASC`
            )
            .all(projectId)
    return rows.map(toSchedule)
  }

  getSchedule(id: string): StewardSchedule | null {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT ${SCHEDULE_COLUMNS} FROM steward_schedules WHERE id = ?`)
      .get(id)
    return row === undefined ? null : toSchedule(row)
  }

  /**
   * Turn a schedule off, or back on. A row the ledger does not hold is a no-op rather than an error:
   * the call comes from a person's toggle, and a schedule deleted underneath it is already "off".
   */
  setScheduleEnabled(id: string, enabled: boolean): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare('UPDATE steward_schedules SET enabled = ? WHERE id = ?')
        .run(enabled ? 1 : 0, id)
    })
  }

  /**
   * Record the person's answer to a semantics change. `parserVersion` is written with it: accepting
   * the new semantics means "this reading is the truth now", and the stored version says which one,
   * so the next upgrade compares against what was accepted rather than against the creation version.
   */
  answerScheduleSemantics(id: string, answer: ScheduleSemantics, parserVersion: number): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare('UPDATE steward_schedules SET semanticsPinned = ?, parserVersion = ? WHERE id = ?')
        .run(answer, parserVersion, id)
    })
  }

  /** Record the parser version whose readings this row now carries, without claiming an answer. */
  adoptScheduleParserVersion(id: string, parserVersion: number): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare('UPDATE steward_schedules SET parserVersion = ? WHERE id = ?')
        .run(parserVersion, id)
    })
  }

  /** Move the window after a roll. A database with no such row is a caller bug, not a state. */
  advanceScheduleWindow(id: string, input: ScheduleWindowAdvance): void {
    this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare('UPDATE steward_schedules SET nextAt = ?, materializedUntil = ? WHERE id = ?')
        .run(input.nextAt, input.materializedUntil, id)
      if (Number(changes) === 0) {
        throw new Error(`steward ledger has no schedule ${id}`)
      }
    })
  }
}

function toSchedule(row: Record<string, unknown>): StewardSchedule {
  const pinned = row.semanticsPinned
  return {
    id: String(row.id),
    projectId: String(row.projectId),
    rrule: String(row.rrule),
    text: String(row.text),
    parserVersion: Number(row.parserVersion),
    enabled: Number(row.enabled) === 1,
    nextAt: row.nextAt === null ? null : Number(row.nextAt),
    materializedUntil: row.materializedUntil === null ? null : Number(row.materializedUntil),
    semanticsPinned: pinned === 'pinned' || pinned === 'current' ? pinned : null,
    createdAt: Number(row.createdAt)
  }
}

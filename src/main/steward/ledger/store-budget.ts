import { SerializedOccurrenceWriter } from './store-occurrences'
import { IN_FLIGHT_RUN_STATES_SQL } from './run-states'
import { costReadingOfRow, isPricedReading } from '../budget/settle-cost'

/**
 * Budget reservations (M4 §9): money is claimed **before** a run starts, inside the same
 * `BEGIN IMMEDIATE` that reads what is already claimed, so five tasks racing for the last of a
 * budget cannot all read "2 dollars left" and all start. The project cap is checked after the
 * global one, in that same transaction: either one reaching its limit refuses the start.
 *
 * A reservation is released by settling it **once** (`settledAt IS NULL` is the guard); a repeat
 * settle changes nothing. An orphan — a run that died without settling — is recognised by its
 * **heartbeat**, not by age: a ten-hour run is alive and must not be reclaimed as abandoned.
 */

/**
 * Which limit a reservation was recorded against. Every dispatch spends the global budget, so the
 * global total counts every row; the project total counts the rows of one project. `scope` records
 * which check refused, which is what a card names.
 */
export type ReservationScope = 'project' | 'global'

/** How many heartbeat periods may pass before an unsettled reservation is an orphan. */
export const RESERVATION_HEARTBEAT_PERIODS = 3

/** One reservation as the ledger keeps it. */
export type BudgetReservation = {
  id: number
  projectId: string
  runId: string
  scope: ReservationScope
  dayKey: string
  estimatedUsd: number
  at: number
  heartbeatAt: number
  settledAt: number | null
}

/** What a claim answered: the reservation, or the scope that had no room. */
export type ClaimResult =
  | { ok: true; id: number }
  | { ok: false; reached: ReservationScope; spentUsd: number; capUsd: number }

/** The caps a claim is checked against; either may be null for "no cap". */
export type BudgetCaps = { projectUsd: number | null; globalUsd: number | null }

export type ClaimInput = {
  projectId: string
  runId: string
  dayKey: string
  estimatedUsd: number
  caps: BudgetCaps
  at: number
}

/** The budget surface the ledger API exposes (v9, §9). */
export type StewardBudgetStore = {
  claimReservation(input: ClaimInput): ClaimResult
  settleReservation(runId: string, spentUsd: number, at: number): boolean
  heartbeatReservations(at: number): number
  reclaimOrphanReservations(
    now: number,
    heartbeatPeriodMs: number,
    periods?: number
  ): BudgetReservation[]
  /** A project total cannot be answered without its project, so the type refuses to ask. */
  spentUsd: {
    (dayKey: string, scope: 'global'): number
    (dayKey: string, scope: 'project', projectId: string): number
  }
  reservationOf(runId: string): BudgetReservation | null
}

const RESERVATION_COLUMNS =
  'id, projectId, runId, scope, dayKey, estimatedUsd, at, heartbeatAt, settledAt'

export abstract class SerializedBudgetWriter extends SerializedOccurrenceWriter {
  /**
   * Claim `estimatedUsd` for one run. Global is checked first, then project; the check and the
   * insert share one transaction. A run that already holds a reservation is answered with that one
   * (`runId` is UNIQUE): re-claiming the same run must not double-charge it.
   */
  claimReservation(input: ClaimInput): ClaimResult {
    return this.runSerializedWrite(() => {
      const existing = this.reservationOf(input.runId)
      if (existing !== null) {
        return { ok: true, id: existing.id }
      }
      const global = this.spentOn(input.dayKey, 'global')
      if (input.caps.globalUsd !== null && global + input.estimatedUsd > input.caps.globalUsd) {
        return {
          ok: false,
          reached: 'global',
          spentUsd: global,
          capUsd: input.caps.globalUsd
        }
      }
      const project = this.spentOn(input.dayKey, 'project', input.projectId)
      if (input.caps.projectUsd !== null && project + input.estimatedUsd > input.caps.projectUsd) {
        return {
          ok: false,
          reached: 'project',
          spentUsd: project,
          capUsd: input.caps.projectUsd
        }
      }
      const { lastInsertRowid } = this.db
        .prepare(
          `INSERT INTO steward_budget_reservations
             (projectId, runId, scope, dayKey, estimatedUsd, at, heartbeatAt, settledAt)
             VALUES (?, ?, 'global', ?, ?, ?, ?, NULL)`
        )
        .run(input.projectId, input.runId, input.dayKey, input.estimatedUsd, input.at, input.at)
      return { ok: true, id: Number(lastInsertRowid) }
    })
  }

  /**
   * Settle one run's reservation. The `settledAt IS NULL` guard is the idempotency: a second settle
   * answers `false` and writes nothing, so a run that both ends and is swept cannot be charged twice.
   */
  settleReservation(runId: string, spentUsd: number, at: number): boolean {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE steward_budget_reservations SET settledAt = ?, estimatedUsd = ?
            WHERE runId = ? AND settledAt IS NULL`
        )
        .run(at, spentUsd, runId)
      return Number(changes) === 1
    })
  }

  /**
   * Refresh the heartbeat of every unsettled reservation **whose run is still in flight**: the
   * router's own beat does this, so a live run is never mistaken for an orphan.
   *
   * Scoped to in-flight runs on purpose. A blanket refresh would renew the rows a dead process left
   * behind as well, making "the heartbeat stopped" unreachable while any router lives — and with it
   * the reclaim this whole mechanism exists for. A run that ended without settling (or a run row
   * that is gone) stops being refreshed and is swept after three periods — charged at the figure
   * its cost row reports when one priced it, and otherwise at what it reserved: the money stays
   * counted either way, because it was already promised to a process.
   */
  heartbeatReservations(at: number): number {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE steward_budget_reservations SET heartbeatAt = ?
            WHERE settledAt IS NULL
              AND runId IN (SELECT id FROM steward_runs WHERE state IN ${IN_FLIGHT_RUN_STATES_SQL})`
        )
        .run(at)
      return Number(changes)
    })
  }

  /**
   * Reclaim reservations whose heartbeat stopped at least `periods` periods ago. Reclaimed money is
   * **counted as spent**, not released: the run may have cost something before it died, and a
   * person guessing "it cost nothing" is the wrong default. `settledAt` marks it so it is counted
   * once.
   */
  reclaimOrphanReservations(
    now: number,
    heartbeatPeriodMs: number,
    periods: number = RESERVATION_HEARTBEAT_PERIODS
  ): BudgetReservation[] {
    return this.runSerializedWrite(() => {
      const cutoff = now - heartbeatPeriodMs * periods
      const rows = this.db
        .prepare(
          `SELECT ${RESERVATION_COLUMNS} FROM steward_budget_reservations
            WHERE settledAt IS NULL AND heartbeatAt < ?`
        )
        .all(cutoff)
      const reclaimed = rows.map(toReservation)
      const settle = this.db.prepare(
        `UPDATE steward_budget_reservations SET settledAt = ?, estimatedUsd = ?
          WHERE id = ? AND settledAt IS NULL`
      )
      // §9: a run priced before it died keeps that bill. Reclaiming at the reserved estimate would
      // charge the day less than a cost row already says it spent. The SELECT matches by identity
      // only — SQL cannot ask the pricing question (a REAL column stores 'abc', and `'abc' >= 0`
      // is true there) — so the row folds through the same costReadingOfRow/isPricedReading pair
      // the outcome settlement applies. A legacy or unquotable row stays at the estimate here
      // exactly as it would when a judgement settles it.
      const costRow = this.db.prepare(
        'SELECT estimatedUsd, source FROM steward_run_costs WHERE runId = ?'
      )
      for (const row of reclaimed) {
        const reading = costReadingOfRow(costRow.get(row.runId))
        const usd = isPricedReading(reading) ? reading.estimatedUsd : row.estimatedUsd
        settle.run(now, usd, row.id)
        row.estimatedUsd = usd
      }
      return reclaimed
    })
  }

  /** What a day and scope already hold — settled rows at what they cost, open ones at what they reserved. */
  spentUsd(dayKey: string, scope: 'global' | 'project', projectId?: string): number {
    this.assertOpen()
    return this.spentOn(dayKey, scope, projectId)
  }

  /** One run's reservation, or null. */
  reservationOf(runId: string): BudgetReservation | null {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT ${RESERVATION_COLUMNS} FROM steward_budget_reservations WHERE runId = ?`)
      .get(runId)
    return row === undefined ? null : toReservation(row)
  }

  /**
   * The day-and-scope total: a settled row counts what it cost, an unsettled one what it reserved.
   * Both are money already promised to a run — a budget that ignored reservations would let five
   * simultaneous claims all pass at once.
   */
  private spentOn(dayKey: string, scope: ReservationScope, projectId?: string): number {
    if (scope === 'project') {
      // A project total without a project id is not zero spent — it is a caller that lost the id.
      // Zero would pass every cap and be quoted to a person as "of $x used"; refusing keeps that
      // silent bypass out of the budget's only arithmetic.
      if (projectId === undefined) {
        throw new Error(
          'a project budget total needs the projectId; without one it cannot be counted'
        )
      }
      return this.totalSql(
        `SELECT COALESCE(SUM(estimatedUsd), 0) AS total FROM steward_budget_reservations
          WHERE dayKey = ? AND projectId = ?`,
        dayKey,
        projectId
      )
    }
    return this.totalSql(
      `SELECT COALESCE(SUM(estimatedUsd), 0) AS total FROM steward_budget_reservations
        WHERE dayKey = ?`,
      dayKey
    )
  }

  /** One `SUM` of one `WHERE`, as a number. */
  private totalSql(sql: string, ...params: string[]): number {
    return Number(this.db.prepare(sql).get(...params)?.total ?? 0)
  }
}

function toReservation(row: Record<string, unknown>): BudgetReservation {
  return {
    id: Number(row.id),
    projectId: String(row.projectId),
    runId: String(row.runId),
    scope: String(row.scope) as ReservationScope,
    dayKey: String(row.dayKey),
    estimatedUsd: Number(row.estimatedUsd),
    at: Number(row.at),
    heartbeatAt: Number(row.heartbeatAt),
    settledAt: row.settledAt === null ? null : Number(row.settledAt)
  }
}

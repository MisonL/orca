import type SyncDatabase from '../../sqlite/sync-database'
import { settledUsdOf, SETTLING_OUTCOMES, type CostReading } from '../budget/settle-cost'

/**
 * Settling a run's budget reservation at the moment the run concludes (M4 §9), inside the caller's
 * transaction: "the work ended" and "its money is now a fact" must not be separable, or a crash
 * between them leaves a reservation the heartbeat sweep would later reclaim as an orphan — charging
 * the day for a run that already reported what it cost.
 *
 * The figure is the run's attributed cost when something priced it (`steward_run_costs`, written
 * where a transcript scanner exists) and the reserved estimate otherwise. Nothing here clamps: a run
 * that cost more than its estimate is charged what it cost.
 *
 * Lives here rather than on a store class because the outcome writer sits *below* the budget writer
 * on the ledger's inheritance chain, and the ledger refuses nested transactions by design.
 */

/**
 * Settle the reservation of a run whose outcome just landed. A run with no reservation (no budget was
 * configured when it started, or it was rolled back before it ever spawned) is a no-op; so is a
 * second settlement of the same row — the `settledAt IS NULL` in the update is the one guard, so the
 * question "has this been settled" is asked by the write that settles it, not by a read that another
 * writer could invalidate.
 */
export function settleReservationOfOutcome(
  db: SyncDatabase,
  runId: string,
  outcome: string,
  at: number
): boolean {
  if (!SETTLING_OUTCOMES.has(outcome)) {
    return false
  }
  const reservation = db
    .prepare('SELECT estimatedUsd, settledAt FROM steward_budget_reservations WHERE runId = ?')
    .get(runId)
  if (reservation === undefined) {
    return false
  }
  const reservedUsd = Number(reservation.estimatedUsd)
  const settled = settledUsdOf(reservedUsd, costReadingOf(db, runId))
  const { changes } = db
    .prepare(
      `UPDATE steward_budget_reservations SET settledAt = ?, estimatedUsd = ?
        WHERE runId = ? AND settledAt IS NULL`
    )
    .run(at, settled.spentUsd, runId)
  return Number(changes) === 1
}

/** The cost row a run was priced with, or null when nothing priced it. */
function costReadingOf(db: SyncDatabase, runId: string): CostReading | null {
  const row = db
    .prepare('SELECT estimatedUsd, source FROM steward_run_costs WHERE runId = ?')
    .get(runId)
  if (row === undefined) {
    return null
  }
  const source = String(row.source)
  return {
    estimatedUsd: row.estimatedUsd === null ? null : Number(row.estimatedUsd),
    source: source === 'session' || source === 'tokens' ? source : 'run-count'
  }
}

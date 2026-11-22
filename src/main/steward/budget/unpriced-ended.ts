/**
 * §9's "unpriced" tally: the ended runs whose budget did not move at a priced figure. It asks
 * `isPricedReading`, the same predicate settlement uses, so the briefing cannot drift from what the
 * ledger actually charged. A row that landed *after* the reservation had already settled does not
 * make the run priced — that money moved at the estimate, and the row can no longer change it.
 */
import { isPricedReading, type CostReading } from './settle-cost'

export type RunCostRow = { estimatedUsd: number | null; source: string; at: number }
export type ReservationRow = { settledAt: number | null }

export function unpricedEndedOf(
  ledger: {
    getRunCost(runId: string): RunCostRow | null
    reservationOf(runId: string): ReservationRow | null
  },
  runs: readonly { id: string; endedAt: number | null }[]
): number {
  return runs.filter((run) => {
    if (run.endedAt === null) {
      return false
    }
    const cost = ledger.getRunCost(run.id)
    if (cost === null || !isPricedReading(readingOfRow(cost))) {
      return true
    }
    const reservation = ledger.reservationOf(run.id)
    return reservation !== null && reservation.settledAt !== null && cost.at > reservation.settledAt
  }).length
}

/** The row as settlement reads it: only `session`/`tokens` with a finite figure can price a run. */
function readingOfRow(cost: RunCostRow): CostReading {
  const source = cost.source
  return {
    estimatedUsd: cost.estimatedUsd,
    source: source === 'session' || source === 'tokens' ? source : 'run-count'
  }
}

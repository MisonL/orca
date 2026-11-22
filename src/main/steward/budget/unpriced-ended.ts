/**
 * §9's "unpriced" tally: the ended runs whose budget moved (or will move) at the estimate instead
 * of a priced figure. The pricing question is the settlement's own — `costReadingOfRow` +
 * `isPricedReading`, the same fold and predicate the outcome path and the reclaim sweep apply — so
 * the three cannot drift.
 *
 * Three shapes, in order:
 *
 * - **No reservation**: no budget was configured when the run dispatched — there is no budget to
 *   settle at anything, so the run is never named. The briefing's sentence is about money
 *   that settled at an estimate; a run that never claimed money did not settle at one.
 * - **Settled**: the money already moved, and settling writes the figure it used back into the
 *   reservation. A priced row whose figure equals that money moved at the row; a different figure
 *   means the money went out at the estimate — the row landed too late to move it. Amounts
 *   decide, not timestamps: millisecond clocks cannot order a settlement and a late row written
 *   in the same tick, the figures can.
 * - **Open**: the settlement has yet to run and will read whatever row exists by then — a priced
 *   row means the estimate will not be used; no row means it will.
 */
import { costReadingOfRow, isPricedReading } from './settle-cost'

export type UnpricedLedger = {
  getRunCost(runId: string): { estimatedUsd: unknown; source: unknown } | null
  reservationOf(runId: string): { estimatedUsd: number; settledAt: number | null } | null
}

export function unpricedEndedOf(
  ledger: UnpricedLedger,
  runs: readonly { id: string; endedAt: number | null }[]
): number {
  return runs.filter((run) => {
    if (run.endedAt === null) {
      return false
    }
    const reservation = ledger.reservationOf(run.id)
    if (reservation === null) {
      return false
    }
    const reading = costReadingOfRow(ledger.getRunCost(run.id))
    if (reservation.settledAt === null) {
      // The settlement has yet to run and will read whatever row exists by then.
      return !isPricedReading(reading)
    }
    return !isPricedReading(reading) || reservation.estimatedUsd !== reading.estimatedUsd
  }).length
}

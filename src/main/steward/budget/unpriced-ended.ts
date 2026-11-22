/**
 * §9's "unpriced" tally: the ended runs whose budget did not move at a priced figure. The pricing
 * question is the settlement's own — `costReadingOfRow` + `isPricedReading`, the same fold and
 * predicate the outcome path and the reclaim sweep apply — so the three cannot drift.
 *
 * Whether the money actually moved at the row is read from the **amounts**, not from timestamps:
 * settling writes the figure it used back into the reservation, so a settled reservation holding a
 * different number than a priced row means that money went out at the estimate — the row landed
 * too late to move it (a slow exit scan behind the heartbeat sweep), or the paths somehow
 * disagreed. Millisecond clocks cannot tell a row written in the same tick as the settlement from
 * one written before it; the figures can.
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
    const reading = costReadingOfRow(ledger.getRunCost(run.id))
    if (!isPricedReading(reading)) {
      return true
    }
    const reservation = ledger.reservationOf(run.id)
    if (reservation === null || reservation.settledAt === null) {
      // Nothing claimed, or the settlement has yet to run: it will read this row when it lands.
      return false
    }
    return reservation.estimatedUsd !== reading.estimatedUsd
  }).length
}

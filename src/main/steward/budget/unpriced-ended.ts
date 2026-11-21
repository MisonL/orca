/**
 * §9's "unpriced" tally: the ended runs whose reservation will settle at the estimate, i.e. those
 * without a cost row or with one settlement refuses to price. It asks `isPricedReading`, the same
 * predicate settlement uses, so the briefing cannot drift from what the ledger actually charged.
 */
import { isPricedReading, type CostReading } from './settle-cost'

export type RunCostRow = { estimatedUsd: number | null; source: string }

export function unpricedEndedOf(
  ledger: { getRunCost(runId: string): RunCostRow | null },
  runs: readonly { id: string; endedAt: number | null }[]
): number {
  return runs.filter((run) => {
    if (run.endedAt === null) {
      return false
    }
    const cost = ledger.getRunCost(run.id)
    return !isPricedReading(cost === null ? null : readingOfRow(cost))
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

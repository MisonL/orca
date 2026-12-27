import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { runStateForExit, type RunExitFacts } from '../run-lifecycle'
import { runCostOfUsage, type RunUsageLookup } from '../budget/run-cost-from-usage'

/**
 * Write what an ending run cost before anyone judges it (M4 §9). Settlement reads
 * `steward_run_costs` in its own transaction when the outcome lands, so a bill written after that
 * judgement would be ignored for the reservation — the day would keep the estimate for a run whose
 * real usage is already known.
 *
 * Only an exit that proves the attempt ended is a bill. A `signaled`/`unknown` exit leaves the run
 * open for a resume and the same provider session keeps spending; recording the partial usage at
 * that instant would pin the later settlement to less than the run actually used. Those runs are
 * priced at their next, real ending.
 *
 * Never throws: failing to price a run must not hold its judgement — the reservation settles at
 * its estimate and the briefing names the run, which is the fallback §9 chose. An unpriced ending
 * also records which gate said no (Q-M5-9, 12-27): `noteCostUnavailable` in the ledger's control
 * state, plus one log line, so the absent cost row reads as a reason rather than a gap.
 */
export async function recordRunCostAtEnd(
  store: LedgerStore,
  run: StewardRunSummary,
  exit: RunExitFacts,
  lookup: RunUsageLookup
): Promise<void> {
  if (runStateForExit(exit) === null) {
    return
  }
  try {
    const usage = await lookup(run)
    const cost = usage === null ? null : runCostOfUsage(run.id, usage, Date.now())
    if (cost !== null) {
      store.recordRunCost(cost)
      return
    }
    // Q-M5-9: an unpriced ending used to leave nothing but the absent row, so "why is this day all
    // estimates" was a dig through the host's files. Name the gate once in the ledger and once in the
    // log; the marker is the latest occurrence, and a priced run never writes one.
    const reason = usage === null ? 'unattributed' : (usage.unavailableReason ?? 'unnamed')
    store.noteCostUnavailable({ reason, runId: run.id }, Date.now())
    console.info(
      `[steward] run ${run.id} ends unpriced (${reason}); its reservation settles at the estimate`
    )
  } catch (error) {
    console.error(
      '[steward] run cost collection failed; the reservation settles at its estimate:',
      error
    )
  }
}

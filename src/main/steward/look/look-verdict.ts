import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { STALLED_CLAIM_MINUTES } from '../router/reconcile-unjudged'

/**
 * The settlement barrier (M5 §4.6), split out of the pass: a finished look is not a verdict until its
 * settlement has either landed or provably stopped coming.
 *
 * Arm one, a `pending` decision younger than the stalled-claim age: the acceptance call runs up to 120s
 * after the run ends, so the row is on its way. Only a claim old enough to be dead releases it — the age
 * bound is boot's own (`STALLED_CLAIM_MINUTES`), but the anchor differs: boot measures `decision.at`
 * (how long a claim has been pending) while this measures the run's ending (how long a verdict has been
 * missing). Same constant, two meanings; changing it moves both.
 *
 * Arm two covers the stretch *before the first row exists*. The look pass creates that window itself:
 * the awake cap stops the run and the pass re-reads its snapshot after the stop, so when the run's
 * terminal write beats that read, the classifier sees a run whose `run-ended` trigger has not reached
 * `claimOf` yet (`router/runner.ts:113-125`) — arm one cannot look ahead to a row nobody wrote. Real
 * shape (12-30 run `b875b4f6`): cap due 00:30:29.336, terminal row 00:30:31.490, `evidence-passed`
 * 00:31:00.408.
 *
 * `bootAnswered` bounds the wait honestly. On a start after sleep or a crash the run is already older
 * than the age bound while its verdict is owed to boot's re-judgement sweep, which the runtime does not
 * await — so age alone would mean "not yet re-requested", not "dead", and the run would be counted
 * failed against a verdict this very start is about to write. Until that sweep answers, hold.
 */
export function settlementBarrierHolds(
  store: LedgerStore,
  run: StewardRunSummary,
  now: number,
  bootAnswered: boolean
): boolean {
  const cutoff = now - STALLED_CLAIM_MINUTES * 60_000
  if (
    store
      .listDecisions({ runId: run.id })
      .some((decision) => decision.stage === 'pending' && decision.at > cutoff)
  ) {
    return true
  }
  if (store.getOutcome(run.id) !== null) {
    return false
  }
  return !bootAnswered || (run.endedAt ?? run.startedAt) > cutoff
}

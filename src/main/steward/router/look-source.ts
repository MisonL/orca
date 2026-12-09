import { isLookTask } from '../look/look-identity'
import type { ClaimFacts } from './runner-context'
import { isLookAroundTrigger } from './rules'

/**
 * Whether the card a judgement is about to write would be a look's (M5 §4.8): a look owes nobody an
 * answer — its successes are suggestions, not approvals, and its failures pause the look instead of
 * asking a person — so every card written on its behalf is suppressed at this one predicate.
 *
 * Three ways to be a look, in the order the facts become available: the run names a look task (the
 * common case — the trigger usually names a run), the subject task itself is one (a refusal that
 * never produced a run still says which task failed), or the trigger is the look's own (a dispatch
 * that failed before any task row existed).
 */
export function isLookClaim(
  claim: ClaimFacts,
  runId: string | null,
  taskId: string | null
): boolean {
  if (runId !== null) {
    const owner = claim.deps.store.getRun(runId)?.taskId ?? null
    if (owner !== null && isLookTask(claim.deps.store, owner)) {
      return true
    }
  }
  if (taskId !== null && isLookTask(claim.deps.store, taskId)) {
    return true
  }
  return isLookAroundTrigger(claim.trigger)
}

import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { queueRetryAt, type RouterSnapshot } from './rules'
import type { ClaimFacts, RouterDeps, SubmitOutcome } from './runner-context'
import { conclude, failClaim } from './runner-records'
import { judgeNow } from './ruleset-versions'

/**
 * The two endings of a claim whose dispatch booked a run that never spawned, plus the snapshot read
 * they share. Apart from the loop because the loop is about judging triggers, and this file is about
 * what the ledger already says once a dispatch died mid-flight.
 */

/**
 * A settled claim whose run is still `launching` with no pty: the process died between the
 * conclusion and the rollback that ends a run nothing ever started. Left alone, boot would plan a
 * `restart` for a process that never existed; ending it here is the same rollback the dispatch's own
 * failure path makes, and it is idempotent, so a redelivery that finds nothing to repair is a no-op.
 */
export function repairUnstartedRun(deps: RouterDeps, decisionId: number): void {
  const produced = deps.store.findRunByDecisionId(decisionId)
  if (produced !== null && produced.ptyId === '' && produced.state === 'launching') {
    deps.store.rollbackUnstartedAttempt(produced.id, { reason: 'unrecorded-launch' })
  }
}

/**
 * A claim whose dispatch booked a run that never spawned. Nothing is dispatched a second time, and the
 * attempt is not reported as a start: the two honest endings are "the host deferred it" — read from the
 * silence-marked project event the dispatch wrote, and recorded as the queue position it is — and
 * "the launch failed", which is a person's question about the run, not a dispatch.
 */
export async function completeUnstarted(
  deps: RouterDeps,
  decisionId: number,
  trigger: RouterTrigger,
  run: Pick<StewardRunSummary, 'id' | 'taskId' | 'attemptOf'>
): Promise<SubmitOutcome> {
  const probe = await snapshotOf(deps, trigger)
  const claim: ClaimFacts = {
    deps,
    decisionId,
    trigger,
    snapshot: probe,
    draft: null,
    // The claim is settled as `admission-deferred` although the rule table, over this snapshot, may
    // have answered a dispatch: record the rule's answer so `--verify` compares like with like.
    ...(probe === null ? {} : { judgement: judgeNow({ snapshot: probe, trigger, draft: null }) })
  }
  const deferred = admissionDeferralOf(deps.store, trigger.projectId, run.id)
  if (deferred === undefined) {
    failClaim(
      claim,
      'the dispatch booked this run and never started it; the launch recorded no reason',
      run.id,
      run.taskId
    )
    // The card is written first so a person is asked; the run is then ended, because a `launching`
    // row with no pty is a process that never existed and boot would try to restart it. A crash
    // between the two writes is repaired on redelivery (see `repairUnstartedRun`).
    deps.store.rollbackUnstartedAttempt(run.id, { reason: 'unrecorded-launch' })
    return { handled: true, decisionId, rule: 'escalate-ambiguous', stage: 'failed' }
  }
  const retryAt = queueRetryAt(claim.snapshot ?? { now: Date.now() }, deferred)
  // Written again only for its dedupe: the dispatch wrote it before the crash, and a second call for
  // the same task is a no-op. What the next tick reads is the decision's `produced`, below.
  claim.deps.store.appendProjectEventOnce({
    projectId: trigger.projectId,
    kind: 'admission-deferred',
    dedupeKey: `admission:${run.taskId}`,
    payload: JSON.stringify({ retryAt }),
    runId: run.id,
    taskId: run.taskId
  })
  conclude(claim, {
    rule: 'admission-deferred',
    verdictKind: 'defer',
    reason: 'the host deferred the dispatch before anything spawned; it stays in the queue',
    produced: { taskId: run.taskId, retryAt, attemptOf: run.attemptOf }
  })
  return { handled: true, decisionId, rule: 'admission-deferred', stage: 'applied' }
}

/** The snapshot, or null when reading the ledger fails: the failure is reported, not swallowed. */
export async function snapshotOf(
  deps: RouterDeps,
  trigger: RouterTrigger
): Promise<RouterSnapshot | null> {
  try {
    return await deps.snapshot(trigger)
  } catch {
    return null
  }
}

/**
 * The retry time the dispatch recorded for a run it deferred. `undefined` means the run was never
 * deferred (no `admission-deferred` event for it); `null` means it was, and the host named no time —
 * the two must not collapse, or a deferred launch reads as a launch with no reason at all.
 */
function admissionDeferralOf(
  store: LedgerStore,
  projectId: string,
  runId: string
): number | null | undefined {
  const event = store
    .listProjectEvents(projectId)
    .toReversed()
    .find((candidate) => candidate.kind === 'admission-deferred' && candidate.runId === runId)
  if (event === undefined) {
    return undefined
  }
  try {
    const retryAt = (JSON.parse(event.payload) as { retryAt?: unknown }).retryAt
    return retryAt === null || typeof retryAt === 'number' ? retryAt : null
  } catch {
    return null
  }
}

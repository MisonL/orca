/**
 * The retry that cannot start yet (design §2.3, §5): the replacement is queued for when the budget
 * allows it, and the run it replaces is concluded as rejected in the same breath. Kept apart from
 * `runner-actions.ts` so `runner-dispatch.ts` can queue a retry without importing the action table
 * that dispatches it — that import was the runner's only cycle.
 */
import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import type { DispatchIntent } from './rules'
import { hasEnded, queueRetryAt, reportOf } from './rules'
import type { ActionContext, SubmitOutcome } from './runner-context'
import { outcomeOf } from './runner-context'

/**
 * A retry the budget cannot start yet: the replacement is queued for when it can, and the run it
 * replaces is recorded as rejected in the same conclusion — the same shape a refused report leaves
 * (design §2.3), so the two entrance points of the automatic retry cannot disagree.
 */
export function queueRetry(
  ctx: ActionContext,
  retry: DispatchIntent,
  reason: string
): SubmitOutcome {
  const taskId = retry.taskId
  if (taskId === null) {
    return ctx.fail(
      'the retry names no task, so there is no queue position to keep it',
      retry.attemptOf,
      null
    )
  }
  const retryAt = queueRetryAt(ctx.snapshot, pauseUntil(ctx.snapshot))
  const rejection = rejectionOf(ctx)
  ctx.silentDeferral({ taskId, retryAt, runId: retry.attemptOf })
  ctx.conclude({
    rule: 'retry-run',
    verdictKind: 'retry',
    reason: `${reason}; the retry waits in the queue until the budget allows it`,
    produced: {
      taskId,
      retryAt,
      attemptOf: retry.attemptOf,
      ...(rejection === undefined ? {} : { outcome: rejection.outcome })
    },
    ...(rejection === undefined ? {} : { outcome: rejection })
  })
  return { handled: true, decisionId: ctx.decisionId, rule: 'retry-run', stage: 'applied' }
}

/**
 * The retry time a paused queue position is due at: the end of the global pause, so a held retry wakes
 * when the steward resumes rather than after the generic backoff while the pause is still on.
 */
function pauseUntil(snapshot: ActionContext['snapshot']): number | null {
  return snapshot.paused.global ? snapshot.paused.globalUntil : null
}

/**
 * The rejection a retry replaces (design §2.3): a run that ended with a provable exit and left no
 * report is `rejected`, and the new attempt is what follows that rejection. A person's retry does not
 * reject anything — their answer already recorded what it meant — and a run with an outcome keeps it.
 */
export function rejectionOf(ctx: ActionContext): StewardRunOutcome | undefined {
  const run = ctx.snapshot.targetRun
  if (ctx.trigger.kind !== 'run-ended' || run === null || !hasEnded(run)) {
    return undefined
  }
  if (reportOf(ctx.snapshot) !== null || ctx.deps.store.getOutcome(run.id) !== null) {
    return undefined
  }
  return outcomeOf(run, 'rejected', 'auto', 'the run ended and left no report to settle')
}

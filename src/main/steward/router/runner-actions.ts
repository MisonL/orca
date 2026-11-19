import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import type { DispatchIntent, DraftPlan, EscalationIntent, RouterVerdict } from './rules'
import { budgetReached, hasEnded, planOf, queueRetryAt, reportOf } from './rules'
import type { ActionContext, SubmitOutcome } from './runner-context'
import { outcomeOf } from './runner-context'
import { startAttempt } from './runner-dispatch'
import { concludeMerged } from './runner-dispatch-records'
import { escalationOutcome, settleRun } from './runner-settlement'

/**
 * The one place a verdict becomes an action (design §5). `evaluate` only names what to do; this table
 * does it, and each branch records the conclusion it actually reached — a dispatch that ended in a
 * queue position is recorded as `admission-deferred`, not as the dispatch it was meant to be.
 */
export async function performVerdict(
  ctx: ActionContext,
  verdict: RouterVerdict
): Promise<SubmitOutcome> {
  switch (verdict.kind) {
    case 'dispatch':
      // The verdict's own rule, never a literal: an event from an external object is recorded under
      // `external-task`, and writing it as `dispatch-task` would make the replay claim a rule that
      // never judged it (§5.1, C-M4-15).
      return await startAttempt(
        ctx,
        verdict.dispatch,
        verdict.rule,
        verdict.reason,
        undefined,
        originOf(verdict)
      )
    case 'retry': {
      // A spent budget stops the start, not the conclusion: the ended run still gets its rejection
      // recorded, and its replacement keeps a queue position for when the budget allows it (design
      // §2.3, §5). Dropping the verdict here — as a budget card alone would — would leave the run
      // unconcluded and the retry lost.
      if (budgetReached(ctx.snapshot) !== null) {
        return queueRetry(ctx, verdict.retry, verdict.reason)
      }
      return await startAttempt(ctx, verdict.retry, 'retry-run', verdict.reason, rejectionOf(ctx))
    }
    case 'accept':
      return await settleRun(ctx, verdict.reason)
    case 'budget':
      return recordBudget(ctx, verdict.reason)
    case 'defer':
      return recordWaitingDeferral(ctx, verdict.reason)
    case 'escalate':
      return recordEscalation(ctx, verdict.reason, verdict.escalation)
    case 'wait':
      return recordWait(ctx)
  }
}

/**
 * Where the work came from, when the verdict names an external object (§5.1): recorded in the
 * dispatch's `produced`, so the task card and its PR link back to the event (C-M4-15).
 */
function originOf(verdict: RouterVerdict): { source: string; externalId: string } | undefined {
  return verdict.kind === 'dispatch' && 'origin' in verdict ? verdict.origin : undefined
}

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
 * The card a person is owed, and — when the escalation is about a proven ending this loop can
 * conclude — the business conclusion that goes with it (operator close without a report,
 * report-less run with no attempts left).
 */
function recordEscalation(
  ctx: ActionContext,
  reason: string,
  escalation: EscalationIntent
): SubmitOutcome {
  const card = ctx.card({
    kind: escalation.card,
    taskId: escalation.taskId,
    runId: escalation.runId,
    detail: escalation.detail,
    plan: planOnCard(ctx, escalation.taskId)
  })
  const outcome = escalationOutcome(ctx, escalation.detail)
  ctx.conclude({
    rule: 'escalate-ambiguous',
    verdictKind: 'escalate',
    reason,
    produced: {
      escalation: { projectEventId: card, kind: escalation.card },
      ...(escalation.taskId === null ? {} : { taskId: escalation.taskId }),
      ...(escalation.consumesQueue === undefined || escalation.consumesQueue === null
        ? {}
        : { consumedQueue: escalation.consumesQueue }),
      ...(outcome === undefined ? {} : { outcome: outcome.outcome })
    },
    ...(outcome === undefined ? {} : { outcome })
  })
  return applied(ctx, 'escalate-ambiguous')
}

/**
 * The plan an escalation card offers when the judgement had none: a queued dispatch escalated on a
 * tick carries the task's stored plan, so "approve this one" is an answer that can actually be
 * carried out. A task row or plan that cannot be read leaves the card without one — the approval
 * then escalates again rather than dispatching something nobody described.
 */
function planOnCard(ctx: ActionContext, taskId: string | null): DraftPlan | null {
  const task =
    taskId === null
      ? null
      : (ctx.snapshot.tasks.find((candidate) => candidate.id === taskId) ?? null)
  const acceptance = task === null ? null : planOf(task)
  if (task === null || acceptance === null) {
    return null
  }
  return {
    goal: task.goal,
    acceptance,
    agent: 'claude',
    taskId: task.id,
    // The queued attempt is still the successor of the run it replaces, even when a person (not
    // the tick) is the one who finally approves it (design §2.2).
    attemptOf: ctx.snapshot.deferred.find((entry) => entry.taskId === task.id)?.attemptOf ?? null
  }
}

/** A spent run budget stops new starts until tomorrow; the card is the only thing a person can do. */
function recordBudget(ctx: ActionContext, reason: string): SubmitOutcome {
  const card = ctx.card({
    kind: 'budget-stop',
    taskId: null,
    runId: null,
    detail: `${reason}; nothing new is dispatched until tomorrow`
  })
  ctx.conclude({
    rule: 'budget-stop',
    verdictKind: 'budget',
    reason,
    produced: { escalation: { projectEventId: card, kind: 'budget-stop' } }
  })
  return applied(ctx, 'budget-stop')
}

/**
 * A queued dispatch that is not due yet. The position — task, retry time, the attempt it replaces —
 * is already recorded by the decision that queued it, and a tick that finds it waiting is only
 * looking again: concluding that observation would write a full snapshot a minute and push the
 * narrative out of the window the view reads (the same shape `recordWait` already avoids). So a
 * tick releases its claim; a defer that is not a tick still records what it did.
 */
function recordWaitingDeferral(ctx: ActionContext, reason: string): SubmitOutcome {
  if (ctx.trigger.kind === 'tick') {
    ctx.deps.store.releaseClaim(ctx.decisionId)
    return { handled: false, decisionId: ctx.decisionId, reason: 'nothing-to-do' }
  }
  // Not reachable today: the only producer of a `defer` verdict is `admission-deferred.applies`,
  // which fires on ticks alone. The branch stays for the day the rule opens up — that change has to
  // bring its own test with it, because nothing here exercises it now.
  ctx.conclude({ rule: 'admission-deferred', verdictKind: 'defer', reason, produced: null })
  return applied(ctx, 'admission-deferred')
}

/**
 * Nothing to settle, dispatch or defer. The claim is released rather than settled as a `wait`: every
 * tick and every minute reaches this rule, and a recorded wait would fill the decision table (and the
 * window the view reads) with an identical 13 KB snapshot a minute. A release keeps idempotency in
 * the claim table — the same trigger redelivered is claimed and judged again.
 */
function recordWait(ctx: ActionContext): SubmitOutcome {
  // An external event whose object already has a task in flight is not "nothing to do": it merged
  // (§5.1). The rule table cannot conclude it — `external-task` applies only when the object is
  // free, which is what makes the merge a fact of this branch rather than of the judgement.
  if (ctx.trigger.kind === 'external' && ctx.snapshot.originInFlight === true) {
    return concludeMerged(
      ctx,
      'external-task',
      'the object already has a task in flight, so this event merged into it',
      ctx.trigger.originKey
    )
  }
  ctx.deps.store.releaseClaim(ctx.decisionId)
  return { handled: false, decisionId: ctx.decisionId, reason: 'nothing-to-do' }
}

/** A conclusion this loop reached and recorded without asking anyone for anything. */
function applied(ctx: ActionContext, rule: Extract<SubmitOutcome, { handled: true }>['rule']) {
  return { handled: true, decisionId: ctx.decisionId, rule, stage: 'applied' } as const
}

/**
 * The rejection a retry replaces (design §2.3): a run that ended with a provable exit and left no
 * report is `rejected`, and the new attempt is what follows that rejection. A person's retry does not
 * reject anything — their answer already recorded what it meant — and a run with an outcome keeps it.
 */
function rejectionOf(ctx: ActionContext): StewardRunOutcome | undefined {
  const run = ctx.snapshot.targetRun
  if (ctx.trigger.kind !== 'run-ended' || run === null || !hasEnded(run)) {
    return undefined
  }
  if (reportOf(ctx.snapshot) !== null || ctx.deps.store.getOutcome(run.id) !== null) {
    return undefined
  }
  return outcomeOf(run, 'rejected', 'auto', 'the run ended and left no report to settle')
}

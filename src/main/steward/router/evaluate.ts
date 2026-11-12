import { snapshotDigestOf } from '../../../shared/steward-m3-digest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type {
  DeferralIntent,
  DraftPlan,
  EscalationIntent,
  RouterRuleEntry,
  RouterSnapshot,
  RouterVerdict,
  RuleContext
} from './rules'
import {
  attemptsRemain,
  budgetReached,
  budgetTally,
  canonicalJson,
  deferredEscalation,
  dispatchableDeferred,
  dispatchIntent,
  dispatchPermission,
  hasEnded,
  planOf,
  provesTheExit,
  reportOf,
  retryAttemptOf,
  retryWanted,
  scopeTaskIdOf,
  startsWork,
  taskOf,
  vetoed,
  waitingDeferred
} from './rules'

/**
 * The rule table and the one pure judgement (design §5). Every rule is `applies` + `decide`, tried
 * in priority order; the first that applies wins. No IO, no `Date.now()`, no mutable state: the
 * clock is `snapshot.now`, the plan is an input, and the verdict only *names* the action to take.
 */

/**
 * Why a person has to decide, and which card they see. Everything the design gives
 * `escalate-ambiguous` lives here: a plan that could not be drafted, a full-access project, a
 * message without observable criteria, a rule vetoed in its scope (see `evaluate`), an exit that
 * proves nothing, an operator close with no report, spent attempts with nothing to settle, and a
 * queued dispatch that outlived its escalation window.
 */
function escalationOf({ snapshot, trigger, draft }: RuleContext): EscalationIntent | null {
  const taskId = snapshot.targetRun?.taskId ?? null
  const approving = trigger.kind === 'human-action' && trigger.action === 'approve-dispatch-once'
  if (trigger.kind === 'message' || approving) {
    if (draft === null) {
      return { card: 'router-error', taskId, runId: null, detail: 'the plan could not be drafted' }
    }
    if (draft.acceptance.criteria.length === 0) {
      return {
        card: 'decision-pending',
        taskId,
        runId: null,
        detail: 'the task has no observable acceptance criteria'
      }
    }
    // An approval is what a full-access project requires; only automatic dispatch is barred.
    if (trigger.kind === 'message' && snapshot.projectPermission === 'full') {
      return {
        card: 'decision-pending',
        taskId,
        runId: null,
        detail: 'a full-access project is never dispatched automatically'
      }
    }
    return null
  }

  if (trigger.kind === 'run-ended') {
    if (!provesTheExit(trigger.cause)) {
      // §2.3: an exit that proves nothing leaves the run in flight for the next boot, so it must
      // never be settled — not even when the snapshot cannot show it.
      return {
        card: 'interrupted',
        taskId,
        runId: trigger.runId,
        detail: `the run ended without a provable cause (${trigger.cause ?? 'none'})`
      }
    }
    if (snapshot.targetRun === null) {
      // The process is proven gone but the snapshot cannot name its run: the router cannot judge,
      // and waiting would swallow the trigger instead of showing the hole.
      return {
        card: 'router-error',
        taskId: null,
        runId: trigger.runId,
        detail: 'the trigger names a run the snapshot does not hold'
      }
    }
    if (trigger.cause === 'operator_close' && reportOf(snapshot) === null) {
      return {
        card: 'router-error',
        taskId,
        runId: trigger.runId,
        detail: 'the operator closed the run and it left no report to verify'
      }
    }
    if (hasEnded(snapshot.targetRun) && reportOf(snapshot) !== null && snapshot.evidence === null) {
      return {
        card: 'router-error',
        taskId,
        runId: trigger.runId,
        detail: 'the run left a report but its evidence could not be read'
      }
    }
    if (hasEnded(snapshot.targetRun) && reportOf(snapshot) === null) {
      return attemptsRemain(taskOf(snapshot))
        ? null
        : {
            card: 'router-error',
            taskId,
            runId: trigger.runId,
            detail: 'the attempts are spent and the run left no report to settle'
          }
    }
    return null
  }

  if (trigger.kind !== 'tick') {
    return null
  }
  // A full-access project is never dispatched automatically (design §2.2) — a queued dispatch is no
  // exception: the permission changed after the queue entry was written, and starting it on a tick
  // would run the rule the person's approval exists for. It becomes their decision instead, and the
  // queue position goes with the card, so the work is not dispatched twice.
  const due = dispatchableDeferred(snapshot)
  if (due !== null && snapshot.projectPermission === 'full') {
    return {
      card: 'decision-pending',
      taskId: due.taskId,
      runId: null,
      detail:
        'a queued dispatch is due, but a full-access project is never dispatched automatically',
      consumesQueue: due.taskId
    }
  }
  return deferredEscalation(snapshot)
}

/**
 * The table, in priority order (design §5). Settlement (`accept-report`, `retry-run`) is tried
 * before the budget and admission gates: a spent budget stops new starts, it does not swallow the
 * outcome of a run that already ended.
 */
export const ROUTER_RULE_TABLE: readonly RouterRuleEntry[] = [
  {
    rule: 'escalate-ambiguous',
    applies: (context) => escalationOf(context) !== null,
    decide: (context) => {
      const escalation = escalationOf(context)
      if (escalation === null) {
        throw new Error('escalation decided without a reason')
      }
      return {
        rule: 'escalate-ambiguous',
        kind: 'escalate',
        reason: escalation.detail,
        escalation
      }
    }
  },
  {
    rule: 'accept-report',
    applies: ({ snapshot, trigger }) =>
      trigger.kind === 'run-ended' &&
      hasEnded(snapshot.targetRun) &&
      snapshot.evidence !== null &&
      reportOf(snapshot) !== null,
    decide: ({ snapshot }) => {
      const run = snapshot.targetRun
      if (run === null) {
        throw new Error('accept-report decided without a run')
      }
      return {
        rule: 'accept-report',
        kind: 'accept',
        reason: 'the run ended and left a report to settle against its evidence',
        settlement: { runId: run.id, taskId: run.taskId }
      }
    }
  },
  {
    rule: 'retry-run',
    applies: ({ snapshot, trigger }) => {
      // The budget is deliberately not checked here: whether a retry may run is the action's question,
      // and a spent budget must still conclude the ended run and keep its replacement in the queue
      // (design §2.3, §5). Returning false here would hand the trigger to `budget-stop`, which writes
      // a card and nothing else — the run would end with no conclusion and no retry to pick up.
      if (trigger.kind === 'human-action') {
        return trigger.action === 'retry-once' || trigger.action === 'redo-output'
      }
      // A report to settle belongs to accept-report, which sits above this rule; a run the ledger
      // still calls in flight has not ended at all, so there is nothing to replace yet.
      return retryWanted(snapshot, trigger)
    },
    decide: ({ snapshot, trigger }) => {
      const task = taskOf(snapshot)
      const attemptOf = retryAttemptOf(trigger)
      return {
        rule: 'retry-run',
        kind: 'retry',
        reason:
          trigger.kind === 'human-action'
            ? 'a person asked for one more attempt'
            : `attempt ${String(task?.attemptCount ?? 'unknown')} is still within MAX_ATTEMPTS`,
        retry: {
          taskId: task?.id ?? null,
          goal: task?.goal ?? null,
          acceptance: task === null ? null : planOf(task),
          agent: 'claude',
          permission: dispatchPermission(snapshot),
          attemptOf
        }
      }
    }
  },
  {
    rule: 'budget-stop',
    applies: ({ snapshot, trigger }) =>
      budgetReached(snapshot) !== null && (startsWork(trigger) || retryWanted(snapshot, trigger)),
    decide: ({ snapshot }) => {
      const reached = budgetReached(snapshot) ?? 'project'
      const { spent, cap } = budgetTally(snapshot, reached)
      return {
        rule: 'budget-stop',
        kind: 'budget',
        reason: `today's ${reached} run budget is spent (${spent} of ${cap})`,
        budget: {
          projectRunsToday: snapshot.budget.projectRunsToday,
          globalRunsToday: snapshot.budget.globalRunsToday,
          reached
        }
      }
    }
  },
  {
    rule: 'admission-deferred',
    applies: ({ snapshot, trigger }) =>
      trigger.kind === 'tick' &&
      dispatchableDeferred(snapshot) === null &&
      waitingDeferred(snapshot).length > 0,
    decide: ({ snapshot }) => {
      const deferral: DeferralIntent = {
        deferred: waitingDeferred(snapshot).map(({ taskId, retryAt }) => ({ taskId, retryAt }))
      }
      return {
        rule: 'admission-deferred',
        kind: 'defer',
        reason: 'the queued dispatch is waiting for its retry time',
        deferral
      }
    }
  },
  {
    rule: 'dispatch-task',
    applies: ({ snapshot, trigger, draft }) => {
      if (trigger.kind === 'tick') {
        return dispatchableDeferred(snapshot) !== null
      }
      const approving =
        trigger.kind === 'human-action' && trigger.action === 'approve-dispatch-once'
      if (trigger.kind !== 'message' && !approving) {
        return false
      }
      if (draft === null || draft.acceptance.criteria.length === 0) {
        return false
      }
      return approving || snapshot.projectPermission !== 'full'
    },
    decide: (context) => {
      const queued = context.trigger.kind === 'tick'
      return {
        rule: 'dispatch-task',
        kind: 'dispatch',
        reason: queued
          ? 'the queued dispatch is due and its plan is complete'
          : 'the message carries observable acceptance criteria',
        dispatch: dispatchIntent(context)
      }
    }
  },
  {
    rule: 'wait',
    applies: () => true,
    decide: () => ({
      rule: 'wait',
      kind: 'wait',
      reason: 'nothing to settle, dispatch or defer yet'
    })
  }
]

/**
 * The one rule that fires: the first table entry whose `applies` answers true, then its verdict. A
 * rule the project has vetoed in the verdict's scope is downgraded to `escalate-ambiguous` (design
 * §2.1: a vetoed rule must not run automatically), and nothing outside that scope is affected —
 * except for the one answer the veto itself offers: "approve this once" is a person spending exactly
 * the exception the card asks for (design §2.4), so it is not downgraded a second time.
 */
export function evaluate(
  snapshot: RouterSnapshot,
  trigger: RouterTrigger,
  draft: DraftPlan | null
): RouterVerdict {
  const context = { snapshot, trigger, draft }
  const entry = ROUTER_RULE_TABLE.find((candidate) => candidate.applies(context))
  const verdict: RouterVerdict = entry?.decide(context) ?? {
    rule: 'wait',
    kind: 'wait',
    reason: 'the rule table named no rule for this trigger'
  }
  return isOnceOnly(trigger) ? verdict : downgradeIfVetoed(verdict, snapshot)
}

/** The one answer that overrides a veto for a single judgement: the card's "approve this once". */
function isOnceOnly(trigger: RouterTrigger): boolean {
  return trigger.kind === 'human-action' && trigger.action === 'approve-dispatch-once'
}

/** `escalate-ambiguous` is already a hand-off, so it is never downgraded further. */
function downgradeIfVetoed(verdict: RouterVerdict, snapshot: RouterSnapshot): RouterVerdict {
  if (verdict.rule === 'escalate-ambiguous') {
    return verdict
  }
  const scope = scopeTaskIdOf(verdict)
  if (!vetoed(snapshot, verdict.rule, scope)) {
    return verdict
  }
  const where = scope === null ? 'this project' : `task ${scope}`
  return {
    rule: 'escalate-ambiguous',
    kind: 'escalate',
    reason: `a person vetoed the ${verdict.rule} rule for ${where}`,
    escalation: {
      card: 'decision-pending',
      taskId: scope,
      runId: snapshot.targetRun?.id ?? null,
      detail: `this ${verdict.rule} judgement was vetoed for ${where}; approve it once to proceed`
    }
  }
}

/**
 * The digest a decision records for its snapshot. The hash itself lives in `shared` so the CLI can
 * recompute it; `canonicalJson` is the one canonical form both halves build on.
 */
export function snapshotDigest(snapshot: RouterSnapshot): string {
  return snapshotDigestOf(canonicalJson(snapshot))
}

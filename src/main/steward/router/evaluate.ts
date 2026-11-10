import { snapshotDigestOf } from '../../../shared/steward-m3-digest'
import type { RouterRule, RouterTrigger } from '../../../shared/steward-m3-types'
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
  canonicalJson,
  DEFERRED_ESCALATE_MINUTES,
  dispatchIntent,
  dispatchPermission,
  dueDeferred,
  GLOBAL_RUN_CAP,
  hasEnded,
  planOf,
  PROJECT_RUN_CAP,
  provesTheExit,
  reportOf,
  startsWork,
  taskOf,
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
      return {
        card: 'interrupted',
        taskId,
        runId: trigger.runId,
        detail: `the run ended without a provable cause (${trigger.cause ?? 'none'})`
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
  const overdue = snapshot.deferred.find(
    (entry) => snapshot.now - entry.since > DEFERRED_ESCALATE_MINUTES * 60_000
  )
  return overdue === undefined
    ? null
    : {
        card: 'decision-pending',
        taskId: overdue.taskId,
        runId: null,
        detail: 'a queued dispatch has waited past its escalation window'
      }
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
      // A retry starts a run, so a spent budget stops it just as it stops a first attempt.
      if (budgetReached(snapshot) !== null) {
        return false
      }
      if (trigger.kind === 'human-action') {
        return trigger.action === 'retry-once' || trigger.action === 'redo-output'
      }
      if (trigger.kind !== 'run-ended' || !provesTheExit(trigger.cause)) {
        return false
      }
      // A report to settle belongs to accept-report, which sits above this rule.
      if (snapshot.evidence !== null && reportOf(snapshot) !== null) {
        return false
      }
      return attemptsRemain(taskOf(snapshot))
    },
    decide: ({ snapshot, trigger }) => {
      const task = taskOf(snapshot)
      const attemptOf =
        trigger.kind === 'run-ended'
          ? trigger.runId
          : trigger.kind === 'human-action'
            ? trigger.targetId
            : null
      return {
        rule: 'retry-run',
        kind: 'retry',
        reason: `attempt ${String(task?.attemptCount ?? 'unknown')} is still within MAX_ATTEMPTS`,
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
    applies: ({ snapshot, trigger }) => startsWork(trigger) && budgetReached(snapshot) !== null,
    decide: ({ snapshot }) => {
      const reached = budgetReached(snapshot) ?? 'project'
      const spent =
        reached === 'project' ? snapshot.budget.projectRunsToday : snapshot.budget.globalRunsToday
      return {
        rule: 'budget-stop',
        kind: 'budget',
        reason: `today's ${reached} run budget is spent (${spent} of ${
          reached === 'project' ? PROJECT_RUN_CAP : GLOBAL_RUN_CAP
        })`,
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
      trigger.kind === 'tick' && waitingDeferred(snapshot).length > 0,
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
        return dueDeferred(snapshot).some((entry) => {
          const task = snapshot.tasks.find((candidate) => candidate.id === entry.taskId)
          return task !== undefined && planOf(task) !== null
        })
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
 * §2.1: a vetoed rule must not run automatically), and nothing outside that scope is affected.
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
  return downgradeIfVetoed(verdict, snapshot)
}

/** Only the rules that act on one run have a task scope; a message has no task yet. */
function scopeTaskId(rule: RouterRule, snapshot: RouterSnapshot): string | null {
  const runScoped = rule === 'accept-report' || rule === 'retry-run'
  return runScoped ? (snapshot.targetRun?.taskId ?? null) : null
}

/** `escalate-ambiguous` is already a hand-off, so it is never downgraded further. */
function downgradeIfVetoed(verdict: RouterVerdict, snapshot: RouterSnapshot): RouterVerdict {
  if (verdict.rule === 'escalate-ambiguous') {
    return verdict
  }
  const scope = scopeTaskId(verdict.rule, snapshot)
  const vetoed = snapshot.overrides.some(
    (override) =>
      override.rule === verdict.rule && (override.taskId === null || override.taskId === scope)
  )
  if (!vetoed) {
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

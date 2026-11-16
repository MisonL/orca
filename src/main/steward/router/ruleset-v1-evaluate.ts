import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type {
  DeferralIntent,
  DraftPlan,
  RouterRuleEntry,
  RouterSnapshotV1,
  RouterVerdict
} from './ruleset-v1-rules'
import {
  budgetReached,
  dispatchIntent,
  dispatchPermission,
  dispatchableDeferred,
  hasEnded,
  planOf,
  reportOf,
  startsWork,
  taskOf,
  vetoed,
  waitingDeferred
} from './ruleset-v1-rules'
import { budgetTally, retryAttemptOf, retryWanted, scopeTaskIdOf } from './ruleset-v1-predicates'
import { escalationOfV1 } from './ruleset-v1-evaluate-escalation'

/**
 * RULESET v1's rule table: the seven M3 rules, frozen as executable code. The `applies`/`decide`
 * functions below are a verbatim copy of `evaluate.ts` at M3's final state, with only the imports
 * redirected to this version's own frozen helpers. Do not edit their semantics; a changed rule is a
 * new `RULESET_VERSIONS` entry.
 */
export const RULESET_V1_TABLE: readonly RouterRuleEntry[] = [
  {
    rule: 'escalate-ambiguous',
    applies: (context) => escalationOfV1(context) !== null,
    decide: (context) => {
      const escalation = escalationOfV1(context)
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
      budgetReached(snapshot) !== null &&
      // The card already written today only silences the *tick* that keeps observing it. A person's
      // message or "approve this once" still reaches this rule: it records what it could not start
      // (one decision, the card deduped onto today's) instead of leaving their answer with no trace.
      (trigger.kind !== 'tick' || !snapshot.budgetStopOpen) &&
      (startsWork(trigger) || retryWanted(snapshot, trigger)),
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
      // A spent budget whose card is already written closes the day to automatic starts. The rule
      // above stops firing for the repeat — it would write an 8 KB conclusion a minute — so this is
      // what keeps a tick that finds a queue entry due from slipping past the budget it reported.
      if (budgetReached(snapshot) !== null && snapshot.budgetStopOpen) {
        return false
      }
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
export function evaluateV1(
  snapshot: RouterSnapshotV1,
  trigger: RouterTrigger,
  draft: DraftPlan | null
): RouterVerdict {
  const context = { snapshot, trigger, draft }
  const entry = RULESET_V1_TABLE.find((candidate) => candidate.applies(context))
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
function downgradeIfVetoed(verdict: RouterVerdict, snapshot: RouterSnapshotV1): RouterVerdict {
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
 * v1's judgement, reduced to the two facts `--verify` compares. It lives here, not in the registry,
 * so that this file alone is the version: a change to how v1 judges is a change to a frozen file and
 * shows up in the hash test.
 */
export function judgeV1(input: {
  snapshot: RouterSnapshotV1
  trigger: RouterTrigger
  draft: DraftPlan | null
}): { rule: string; kind: RouterVerdict['kind'] } {
  const verdict = evaluateV1(input.snapshot, input.trigger, input.draft)
  return { rule: verdict.rule, kind: verdict.kind }
}

import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import { LOOK_AROUND_SOURCE } from '../../../shared/steward-m3-types'
import type { StewardRunSummary, StewardTask } from '../ledger/types'
import { assessReport, validateAcceptance } from './completion'
import {
  attemptsRemain,
  budgetReached,
  dispatchPermission,
  hasEnded,
  planOf,
  queueRetryAt,
  reportOf,
  taskOf,
  vetoed,
  type DispatchIntent,
  type DraftPlan
} from './rules'
import type { ActionContext, SubmitOutcome } from './runner-context'
import { outcomeOf } from './runner-context'
import { startAttempt } from './runner-dispatch'
import type { RunEvidence } from './evidence'

/**
 * Settling the report of a run that ended (design §2.3): the evidence decides whether the report may
 * count, then the independent acceptance decides whether the criteria are met. The two are separate
 * questions and either one can refuse; only both passing lets the run wait for a person's "accepted".
 *
 * Nothing here writes `accepted`: that word belongs to a person's answer, which is why the best
 * automatic conclusion is `evidence-passed`.
 */

/** The report the judge reads: the snapshot's copy, or the one the evidence read. */
type JudgeInput = {
  run: Pick<StewardRunSummary, 'id' | 'taskId'>
  task: StewardTask
  evidence: RunEvidence
  required: string[]
}

/**
 * Judge one run's report and record what the facts support. The outcome row and the decision land
 * together through the caller's `conclude`, so a settled decision never disagrees with the outcome.
 */
export async function settleRun(ctx: ActionContext, reason: string): Promise<SubmitOutcome> {
  const run = ctx.snapshot.targetRun
  const evidence = ctx.snapshot.evidence
  const task = taskOf(ctx.snapshot)
  if (run === null || evidence === null || task === null) {
    return ctx.fail(
      'the run this report belongs to could not be read back with its evidence',
      run?.id ?? null,
      task?.id ?? null
    )
  }
  const plan = planOf(task)
  if (plan === null) {
    // Nothing to judge against: a task row without a readable plan cannot be settled by a report,
    // and a person decides what to do with the output it did produce.
    return escalateUnplanned(ctx, run, task)
  }
  const judge: JudgeInput = { run, task, evidence, required: plan.criteria }
  // A dispatch always declares what the run will be judged on; settling against nothing would call a
  // run complete on criteria nobody wrote (design §2.3: every criterion must be covered).
  if (judge.required.length === 0) {
    return ctx.fail(
      'the task declares no acceptance criteria to settle the run against',
      run.id,
      task.id
    )
  }
  // Bypassing `verify` leaves no trustworthy command evidence, whatever the report claims.
  if (evidence.bypassDetected) {
    return recordNotVerified(
      ctx,
      run,
      task.id,
      'the run ran commands without `orca steward verify`'
    )
  }
  const assessment = assessReport(ctx.snapshot.report ?? evidence.report, evidence)
  if (!assessment.acceptable) {
    return refuse(ctx, judge, assessment.reasons)
  }
  const conclusion = await ctx.deps.acceptance(run, evidence, judge.required)
  if (conclusion === null) {
    // The judge could not answer at all (timeout, a CLI that died, an unreadable reply). That is
    // not a refusal of the report and must not be recorded as one: a person decides, and the run
    // keeps whatever conclusion it already has.
    return escalateUnjudged(ctx, run, task)
  }
  const checked = validateAcceptance(conclusion, judge.required, evidence)
  return checked.accepted
    ? recordEvidencePassed(ctx, judge, reason)
    : refuse(ctx, judge, checked.reasons)
}

/**
 * The report does not count. One more attempt while the task has one left, otherwise the run is a
 * failure a person has to pick up (design §2.3).
 *
 * The rejection is recorded with whatever the replacement did, in one conclusion: a settled
 * settlement followed by a separate start would leave a crash window where the rejection is written
 * and the replacement never started, with nothing left to retry from.
 */
async function refuse(
  ctx: ActionContext,
  judge: JudgeInput,
  reasons: string[]
): Promise<SubmitOutcome> {
  const detail = reasons.join('; ')
  const outcome = outcomeOf(judge.run, 'rejected', 'auto', detail)
  // A refused look is terminal on the spot (M5 §4.6, A-M5-8): a look has no automatic replacement,
  // so the attempt budget a plain task would retry within says nothing here. The card this writes
  // as a look's is exempted by Task 6's writeCard.
  if (judge.task.source === LOOK_AROUND_SOURCE || !attemptsRemain(judge.task)) {
    const card = ctx.card({
      kind: 'router-error',
      taskId: judge.task.id,
      runId: judge.run.id,
      detail
    })
    ctx.conclude({
      rule: 'accept-report',
      verdictKind: 'accept',
      reason: detail,
      produced: {
        // A refused look owes nobody a card (M5 §4.8): the conclusion names one only when written.
        ...(card === null ? {} : { escalation: { projectEventId: card, kind: 'router-error' } }),
        outcome: 'failed'
      },
      outcome: outcomeOf(judge.run, 'failed', 'auto', detail)
    })
    return { handled: true, decisionId: ctx.decisionId, rule: 'accept-report', stage: 'applied' }
  }
  // A vetoed `retry-run` is a person saying "do not start another attempt on this task by
  // yourselves". It still stops the replacement here — this path is the automatic retry's other
  // entrance, and `evaluate` only guards the rule table's.
  if (vetoed(ctx.snapshot, 'retry-run', judge.task.id)) {
    return escalateVetoedRetry(ctx, judge, detail, outcome)
  }
  // Settlement comes before the gates, but the replacement start does not: a spent budget stops it
  // just as it stops a first attempt (design §5). The judgement is one conclusion either way — the
  // settlement — and, when the budget says no, the queue position rides in its produced.
  if (budgetReached(ctx.snapshot) !== null) {
    const retryAt = queueRetryAt(ctx.snapshot, null)
    ctx.silentDeferral({ taskId: judge.task.id, retryAt, runId: judge.run.id })
    ctx.conclude({
      rule: 'accept-report',
      verdictKind: 'accept',
      reason: `${detail}; the replacement attempt waits in the queue until the budget allows it`,
      produced: { outcome: 'rejected', taskId: judge.task.id, retryAt, attemptOf: judge.run.id },
      outcome
    })
    return { handled: true, decisionId: ctx.decisionId, rule: 'accept-report', stage: 'applied' }
  }
  // The next attempt is what makes `rejected` useful; it runs under this same decision, because
  // `evaluate` answers one verdict per trigger and this verdict was "settle the report".
  return await startAttempt(
    ctx,
    retryIntent(ctx, judge.task, judge.run),
    'retry-run',
    'the rejected report is replaced by one more attempt',
    outcome
  )
}

/**
 * The replacement a person vetoed, offered back as the thing a veto always offers: one dispatch they
 * approve themselves (design §2.1, §2.4 — the same hand-off `evaluate` makes for a vetoed rule). The
 * rejection is recorded either way: the report did not count.
 */
function escalateVetoedRetry(
  ctx: ActionContext,
  judge: JudgeInput,
  detail: string,
  outcome: StewardRunOutcome
): SubmitOutcome {
  const card = ctx.card({
    kind: 'decision-pending',
    taskId: judge.task.id,
    runId: judge.run.id,
    detail: `${detail}; automatic retries are vetoed for this task, so approve one attempt to start the replacement`,
    plan: retryPlanOf(judge)
  })
  ctx.conclude({
    rule: 'accept-report',
    verdictKind: 'accept',
    reason: `${detail}; the replacement waits for a person because retry-run is vetoed`,
    produced: {
      ...(card === null ? {} : { escalation: { projectEventId: card, kind: 'decision-pending' } }),
      outcome: 'rejected',
      taskId: judge.task.id
    },
    outcome
  })
  return { handled: true, decisionId: ctx.decisionId, rule: 'accept-report', stage: 'applied' }
}

/**
 * The plan the veto card offers: the replacement exactly as `retryIntent` would have dispatched it.
 */
function retryPlanOf(judge: JudgeInput): DraftPlan | null {
  const acceptance = planOf(judge.task)
  return acceptance === null
    ? null
    : {
        goal: judge.task.goal,
        acceptance,
        agent: 'claude',
        taskId: judge.task.id,
        attemptOf: judge.run.id
      }
}

/**
 * A report nobody could judge — the acceptance session answered nothing — handed to a person. The run
 * is not concluded: there is no evidence that it failed, and recording one would spend an attempt
 * on a judgement that never happened.
 */
function escalateUnjudged(
  ctx: ActionContext,
  run: Pick<StewardRunSummary, 'id' | 'taskId'>,
  task: StewardTask
): SubmitOutcome {
  const card = ctx.card({
    kind: 'decision-pending',
    taskId: task.id,
    runId: run.id,
    detail: 'the run left a report, but the acceptance judge could not answer'
  })
  ctx.conclude({
    rule: 'escalate-ambiguous',
    verdictKind: 'escalate',
    reason: 'the acceptance judge could not answer, so the report is left for a person',
    produced: {
      ...(card === null ? {} : { escalation: { projectEventId: card, kind: 'decision-pending' } }),
      taskId: task.id
    }
  })
  return { handled: true, decisionId: ctx.decisionId, rule: 'escalate-ambiguous', stage: 'applied' }
}

/**
 * A run whose report arrived but whose task row carries no readable plan (a session started by hand,
 * or a row this build cannot parse). There is no criterion to settle it against, so nothing is
 * concluded about the run: the output is handed to a person, who decides whether to accept or redo it.
 */
function escalateUnplanned(
  ctx: ActionContext,
  run: Pick<StewardRunSummary, 'id' | 'taskId'>,
  task: StewardTask
): SubmitOutcome {
  const card = ctx.card({
    kind: 'decision-pending',
    taskId: task.id,
    runId: run.id,
    detail: 'the run left a report, but its task has no acceptance plan to settle it against'
  })
  ctx.conclude({
    rule: 'escalate-ambiguous',
    verdictKind: 'escalate',
    reason: 'the task carries no acceptance plan, so the report cannot be settled automatically',
    produced: {
      ...(card === null ? {} : { escalation: { projectEventId: card, kind: 'decision-pending' } }),
      taskId: task.id
    }
  })
  return { handled: true, decisionId: ctx.decisionId, rule: 'escalate-ambiguous', stage: 'applied' }
}

/** What the next attempt is told: the same task, the same criteria, replacing the rejected run. */
function retryIntent(
  ctx: ActionContext,
  task: StewardTask,
  run: Pick<StewardRunSummary, 'id' | 'taskId'>
): DispatchIntent {
  return {
    taskId: task.id,
    goal: task.goal,
    acceptance: planOf(task),
    agent: 'claude',
    permission: dispatchPermission(ctx.snapshot),
    attemptOf: run.id
  }
}

/** Both questions passed: the run waits for a person, and `accepted` is not written here. */
function recordEvidencePassed(
  ctx: ActionContext,
  judge: JudgeInput,
  reason: string
): SubmitOutcome {
  ctx.card({
    kind: 'evidence-passed',
    taskId: judge.task.id,
    runId: judge.run.id,
    detail:
      'the evidence and the acceptance both passed; a person decides what to do with the output'
  })
  ctx.conclude({
    rule: 'accept-report',
    verdictKind: 'accept',
    reason,
    produced: { outcome: 'evidence-passed' },
    outcome: outcomeOf(judge.run, 'evidence-passed', 'auto', reason)
  })
  if (judge.task.source === LOOK_AROUND_SOURCE) {
    // A passing look ends its object's work although `evidence-passed` keeps claims for the person
    // a plain task still waits on (M5 §4.8): nobody owes a look an answer, so its day slot releases
    // here — after the conclusion, so a settlement that failed to record never frees the object.
    ctx.deps.store.releaseOriginClaimForRun(judge.run.id)
  }
  return { handled: true, decisionId: ctx.decisionId, rule: 'accept-report', stage: 'applied' }
}

/**
 * The run produced nothing a person may trust: commands bypassed `verify`, or the operator closed the
 * run and it left no report. The process fact stands, the business conclusion is `not-verified`, and
 * the card is the ordinary failure one.
 */
export function recordNotVerified(
  ctx: ActionContext,
  run: Pick<StewardRunSummary, 'id' | 'taskId'>,
  taskId: string,
  detail: string
): SubmitOutcome {
  const card = ctx.card({ kind: 'router-error', taskId, runId: run.id, detail })
  ctx.conclude({
    rule: 'escalate-ambiguous',
    verdictKind: 'escalate',
    reason: detail,
    produced: {
      ...(card === null ? {} : { escalation: { projectEventId: card, kind: 'router-error' } }),
      outcome: 'not-verified'
    },
    outcome: outcomeOf(run, 'not-verified', 'auto', detail)
  })
  return { handled: true, decisionId: ctx.decisionId, rule: 'escalate-ambiguous', stage: 'applied' }
}

/**
 * The conclusion the escalation of an ended run reaches, when it reaches one: an operator close with
 * no report is `not-verified` (a proven ending), and a report-less run whose attempts are spent is
 * `failed`. Everything else escalates without concluding anything about the run.
 */
export function escalationOutcome(
  ctx: ActionContext,
  detail: string
): StewardRunOutcome | undefined {
  const run = ctx.snapshot.targetRun
  if (ctx.trigger.kind !== 'run-ended' || run === null || !hasEnded(run)) {
    return undefined
  }
  if (ctx.snapshot.watchdogEnded) {
    // C-M4-22: the watchdog's kill is the steward's own verdict that this attempt failed. It is not an
    // operator close (that one is `not-verified`), and the failure path that follows is the retry.
    return outcomeOf(run, 'failed', 'auto', detail)
  }
  if (ctx.trigger.cause === 'operator_close' && reportOf(ctx.snapshot) === null) {
    return outcomeOf(run, 'not-verified', 'auto', detail)
  }
  if (reportOf(ctx.snapshot) === null && !attemptsRemain(taskOf(ctx.snapshot))) {
    return outcomeOf(run, 'failed', 'auto', detail)
  }
  return undefined
}

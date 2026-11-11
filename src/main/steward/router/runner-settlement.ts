import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import type { StewardRunSummary, StewardTask } from '../ledger/types'
import { assessReport, validateAcceptance } from './completion'
import {
  attemptsRemain,
  budgetReached,
  dispatchPermission,
  hasEnded,
  planOf,
  reportOf,
  taskOf,
  type DispatchIntent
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
  const judge: JudgeInput = { run, task, evidence, required: planOf(task)?.criteria ?? [] }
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
  const checked = validateAcceptance(conclusion, judge.required, evidence)
  return checked.accepted
    ? recordEvidencePassed(ctx, judge, reason)
    : refuse(ctx, judge, checked.reasons)
}

/**
 * The report does not count. One more attempt while the task has one left, otherwise the run is a
 * failure a person has to pick up (design §2.3).
 */
async function refuse(
  ctx: ActionContext,
  judge: JudgeInput,
  reasons: string[]
): Promise<SubmitOutcome> {
  const detail = reasons.join('; ')
  if (!attemptsRemain(judge.task)) {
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
      produced: { escalation: { projectEventId: card, kind: 'router-error' }, outcome: 'failed' },
      outcome: outcomeOf(judge.run, 'failed', 'auto', detail)
    })
    return { handled: true, decisionId: ctx.decisionId, rule: 'accept-report', stage: 'applied' }
  }
  ctx.conclude({
    rule: 'accept-report',
    verdictKind: 'accept',
    reason: detail,
    produced: { outcome: 'rejected' },
    outcome: outcomeOf(judge.run, 'rejected', 'auto', detail)
  })
  // Settlement comes before the gates, but the replacement start does not: a spent budget stops it
  // just as it stops a first attempt (design §5). The rejection is recorded, the task waits in the
  // queue the deferral names, and a later tick starts it once the budget allows. One conclusion, not
  // two: the judgement that fired was the settlement, so the decision keeps that rule and carries
  // the queue position in its produced — a second `conclude` would overwrite both and leave the
  // rejection attributable only by timestamp.
  if (budgetReached(ctx.snapshot) !== null) {
    ctx.silentDeferral({ taskId: judge.task.id, retryAt: null, runId: judge.run.id })
    ctx.conclude({
      rule: 'accept-report',
      verdictKind: 'accept',
      reason: `${detail}; the replacement attempt waits in the queue until the budget allows it`,
      produced: {
        outcome: 'rejected',
        taskId: judge.task.id,
        retryAt: null,
        attemptOf: judge.run.id
      },
      outcome: outcomeOf(judge.run, 'rejected', 'auto', detail)
    })
    return { handled: true, decisionId: ctx.decisionId, rule: 'accept-report', stage: 'applied' }
  }
  // The next attempt is what makes `rejected` useful; it runs under this same decision, because
  // `evaluate` answers one verdict per trigger and this verdict was "settle the report".
  return await startAttempt(
    ctx,
    retryIntent(ctx, judge.task, judge.run),
    'retry-run',
    'the rejected report is replaced by one more attempt'
  )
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
      escalation: { projectEventId: card, kind: 'router-error' },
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
  if (ctx.trigger.cause === 'operator_close' && reportOf(ctx.snapshot) === null) {
    return outcomeOf(run, 'not-verified', 'auto', detail)
  }
  if (reportOf(ctx.snapshot) === null && !attemptsRemain(taskOf(ctx.snapshot))) {
    return outcomeOf(run, 'failed', 'auto', detail)
  }
  return undefined
}

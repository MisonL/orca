import type {
  AcceptanceConclusion,
  HumanAction,
  ProducedJson,
  RouterRule,
  RouterTrigger,
  RouterVerdictKind,
  StewardRunOutcome
} from '../../../shared/steward-m3-types'
import type { DispatchTaskInput } from '../dispatch/dispatch-plan'
import type { DispatchResult } from '../dispatch/dispatch-task'
import type { BudgetPlan } from '../budget/budget-plan'
import type { LedgerStore } from '../ledger/store'
import type { StewardRun } from '../ledger/types'
import type { RunEvidence } from './evidence'
import type { DraftPlan, RouterSnapshot } from './rules'

/**
 * The runner's own vocabulary (design §2.1, §2.4, §5): what a `submit` did, what the loop may ask of
 * the outside world, and the one record a judgement leaves. Kept apart from the loop so the action
 * files, the settlement file and the runner can share it without importing each other.
 */

/** What one `submit` did: nothing to do (its claim released), or a recorded conclusion. */
export type SubmitOutcome =
  | {
      handled: false
      decisionId: number
      /**
       * `already-settled`: the decision was already concluded. `nothing-to-do`: the judgement found
       * nothing to act on and its pending claim was released, so a redelivery may judge again.
       */
      reason: 'already-settled' | 'nothing-to-do'
    }
  | { handled: true; decisionId: number; rule: RouterRule; stage: 'applied' | 'failed' }

/** Everything one judgement and its action are written against. */
export type Claim = {
  deps: RouterDeps
  decisionId: number
  trigger: RouterTrigger
  snapshot: RouterSnapshot | null
  draft: DraftPlan | null
  /**
   * What the rule table concluded for this claim, when an action would otherwise rewrite it (M4
   * C-M4-24): the deferral of a dispatch, the repair of a run that never started. Unset for a
   * conclusion that records exactly what `evaluate` reached.
   */
  judgement?: { rule: string; kind: string }
}

/** What a verdict's action needs, for the path where the snapshot could not be read at all. */
export type ClaimFacts = Omit<Claim, 'snapshot'> & { snapshot: RouterSnapshot | null }

/** Everything the loop does not own: the ledger, the two model sessions, the spawn and the stop. */
export type RouterDeps = {
  store: LedgerStore
  snapshot(trigger: RouterTrigger): Promise<RouterSnapshot>
  draftPlan(trigger: RouterTrigger): Promise<DraftPlan | null>
  acceptance(
    run: StewardRun,
    evidence: RunEvidence,
    required: string[]
  ): Promise<AcceptanceConclusion | null>
  dispatch(input: DispatchTaskInput): Promise<DispatchResult>
  /**
   * The day's dollar caps and what one attempt is assumed to cost (M4 §9), or null when no budget is
   * configured right now. Asked afresh on every dispatch: a person who turns the block off stops
   * being claimed against it on the next judgement, not the next restart. Absent means this build
   * has no settings source at all; null means the source answered "nothing to cap".
   */
  budget?: (now: number) => BudgetPlan | null
  /** The runtime's stop channel; only ever called for a run that is still in flight. */
  stopRun(runId: string): Promise<'stopped' | 'already-ended' | 'failed'>
  /**
   * M4 §5.3 7H: after a person's answer commits, the host may mirror it back to the IM conversation
   * the trigger came from. Optional — builds without IM have no way to send — and best-effort: a
   * failure must never undo an answer the ledger already recorded.
   */
  writeBackAnswer?(input: { decisionId: number; action: HumanAction }): Promise<void> | void
  /**
   * How the host places a worktree id (M4 §7). A folder workspace id, `folder:<id>`, carries no
   * path; with an answer the dispatcher creates the per-task workspace under it, and a null answer
   * refuses the dispatch instead of making a directory named after the id. Absent keeps the
   * id-splitting fallback that git-only hosts and the tests have always used.
   */
  projectDirectory?(worktreeId: string): string | null
}

/** A person's answer to a card, as the view sends it (design §2.4). */
export type HumanActionInput = {
  action: HumanAction
  /**
   * The card the person answered, as `answerPending` addresses it (`event:<id>`), or — for an action
   * about a run — the run's id. A bare number is read as a card id.
   */
  targetId: string
  decisionId?: number
  feedback?: string
}

/** The fifth field `handleHumanAction` needs: the loop's own `submit`, so an answer is a trigger. */
export type HumanActionCall = HumanActionInput & {
  deps: RouterDeps
  submit(trigger: RouterTrigger): Promise<SubmitOutcome>
}

/**
 * Every card kind the router answers (design §2.4's six, plus the progress watchdog's alert, which
 * M4 §8.1 gave the same two answers as a stall); `admission-deferred` is silent and never a card.
 */
export type CardKind =
  | 'decision-pending'
  | 'evidence-passed'
  | 'router-error'
  | 'interrupted'
  | 'budget-stop'
  | 'stalled'
  | 'progress-stalled'

/** One card to write, with the subject it is about (both may be null for a project-wide card). */
export type CardInput = {
  kind: CardKind
  taskId: string | null
  runId: string | null
  detail: string
  /**
   * The plan the card offers, when the judgement has no draft of its own. A queued dispatch
   * escalated on a tick carries the task's stored plan, so "approve this one" can dispatch it.
   */
  plan?: DraftPlan | null
}

/**
 * What the ledger keeps for a queued dispatch: the shape `buildSnapshot` derives `deferred` from.
 * `attemptOf` is the run the queued attempt replaces (design §2.2), so the run started from the
 * queue is still the rejected run's successor; `outcome` is the conclusion the same decision
 * reached when it could not start anything (a rejection held back by the budget).
 */
export type DeferralRecord = {
  taskId: string
  retryAt: number | null
  attemptOf?: string | null
  outcome?: string
}

/** What a judgement concluded, ready to be recorded: the verdict, and the outcome it settled. */
export type Conclusion = {
  rule: RouterRule
  verdictKind: RouterVerdictKind
  reason: string
  /** The `ProducedJson` the record declares, or a rule's own record (`admission-deferred`). */
  produced: ProducedJson | DeferralRecord | null
  /** The business conclusion about a run, when the judgement reached one. */
  outcome?: StewardRunOutcome
  /**
   * What the rule table concluded before this action replaced it (M4 C-M4-24). Only the actions that
   * deliberately rewrite a verdict set it — a deferred dispatch, an unjudged report — so `--verify`
   * rejudges the rule and compares against this rather than against the rewrite.
   */
  ruleJudgement?: { rule: string; kind: string }
}

/**
 * What one verdict's action may do. The four callbacks are the loop's single write paths — a
 * conclusion, a card, the silent queue event, and an escalation of a failure — so no action file
 * writes the ledger on its own terms.
 */
export type ActionContext = {
  deps: RouterDeps
  decisionId: number
  trigger: RouterTrigger
  snapshot: RouterSnapshot
  /** The plan the judgement was made with; the card carries it, so an approval need not re-draft. */
  draft: DraftPlan | null
  conclude(conclusion: Conclusion): void
  /**
   * Write an escalation card at most once per dedupe key; returns the project event row id, or null
   * when the claim was a look's and no card is owed (M5 §4.8). A conclusion then carries no
   * `produced.escalation`: it must never name a card the ledger does not hold.
   */
  card(input: CardInput): number | null
  /** The silent queue event a deferred dispatch writes (`admission:<taskId>`). */
  silentDeferral(input: { taskId: string; retryAt: number | null; runId: string | null }): void
  /** Escalate a failed judgement or action, without a second card for a run that already has one. */
  fail(detail: string, runId: string | null, taskId: string | null): SubmitOutcome
  /**
   * Record the failure with no card at all, for a case where the card that explains it already exists
   * (a watchdog kill). The decision and its outcome are still written; only the escalation is skipped.
   */
  failSkipCard(detail: string, runId: string | null, taskId: string | null): SubmitOutcome
}

/** The card id a `targetId` names, or null when it names something else (a run, most often). */
export function cardIdOf(targetId: string): number | null {
  const match = /^(?:event:)?(\d+)$/.exec(targetId)
  return match === null ? null : Number(match[1])
}

/** A business conclusion about one run, as `steward_run_outcomes` records it. */
export function outcomeOf(
  run: Pick<StewardRun, 'id' | 'taskId'>,
  outcome: StewardRunOutcome['outcome'],
  decidedBy: string,
  detail: string
): StewardRunOutcome {
  return {
    runId: run.id,
    taskId: run.taskId,
    outcome,
    evidenceJson: JSON.stringify({ detail }),
    decidedBy,
    at: Date.now()
  }
}

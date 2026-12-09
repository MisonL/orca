import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { LOOK_AROUND_SOURCE } from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { permissionEffectiveFromArgv } from '../dispatch/dispatch-plan'
import { splitAgentArgs } from '../recovery/plan-recovery'
import { evaluate } from './evaluate'
import { judgeNow } from './ruleset-versions'
import { planOf, type DraftPlan, type RouterSnapshot } from './rules'
import { performVerdict } from './runner-actions'
import {
  cardIdOf,
  type ActionContext,
  type Claim,
  type ClaimFacts,
  type HumanActionInput,
  type RouterDeps,
  type SubmitOutcome
} from './runner-context'
import { performHumanAction } from './runner-human'
import { conclude, failClaim, writeCard } from './runner-records'
import { completeUnstarted, repairUnstartedRun, snapshotOf } from './runner-unstarted'

export type { HumanActionInput, RouterDeps, SubmitOutcome } from './runner-context'

/**
 * The loop (design §2.1, §5): claim the trigger, judge it against a snapshot of the whole ledger, act,
 * and only then record what was concluded. Three properties are the point of this file:
 *
 * - **One at a time.** Every `submit` goes through one promise chain, so a judgement never reads the
 *   ledger while another one is acting on it; a redelivered trigger waits instead of racing.
 * - **Claimed before anything happens.** `claimTrigger` writes the `pending` row first, so a crash
 *   leaves a claim to resume rather than a second dispatch (the row is a unique index on the trigger).
 * - **Settled from what happened.** The rule and verdict recorded are the ones the action reached: a
 *   dispatch the host queued is `admission-deferred`, one that could not start is an escalation.
 */

export type RouterRunner = {
  submit(trigger: RouterTrigger): Promise<SubmitOutcome>
  handleHumanAction(input: HumanActionInput): Promise<void>
}

export function createRouterRunner(deps: RouterDeps): RouterRunner {
  let tail: Promise<unknown> = Promise.resolve()

  /** The single waiter chain: the next judgement starts only when the previous one has finished. */
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = tail.then(run, run)
    tail = next.then(noop, noop)
    return next
  }

  async function submit(trigger: RouterTrigger): Promise<SubmitOutcome> {
    return await enqueue(async () => await runTrigger(deps, trigger))
  }

  async function handleHumanAction(input: HumanActionInput): Promise<void> {
    await performHumanAction({ deps, submit, ...input })
  }

  return { submit, handleHumanAction }
}

/**
 * One trigger, from claim to settlement. A redelivered trigger that was already settled does nothing;
 * one whose action never finished is resumed — either by completing the run it produced, or by redoing
 * the action, whose writes are all deduplicated.
 */
async function runTrigger(deps: RouterDeps, trigger: RouterTrigger): Promise<SubmitOutcome> {
  const claim = claimOf(deps, trigger)
  let judged: JudgedInputs | null = null
  if (!claim.claimed && claim.stage === 'applied') {
    repairUnstartedRun(deps, claim.id)
    return { handled: false, decisionId: claim.id, reason: 'already-settled' }
  }
  try {
    const produced = deps.store.findRunByDecisionId(claim.id)
    if (produced !== null && produced.ptyId !== '') {
      return await completeClaim(deps, claim.id, trigger, produced)
    }
    // A run the dispatch booked and never spawned is not a dispatch: completing it as one would tell
    // the replay a run started and lose the queue position the host deferred. What the ledger holds
    // about that attempt is what gets recorded.
    if (produced !== null) {
      return await completeUnstarted(deps, claim.id, trigger, produced)
    }
    const draft = await draftOf(deps, trigger)
    const snapshot = await deps.snapshot(trigger)
    const verdict = evaluate(snapshot, trigger, draft)
    // Everything the judgement saw, kept for the failure path: an action that throws after this
    // still has to record what the rule said, so `--verify` does not read the failure as tampering.
    judged = { snapshot, draft, judgement: { rule: verdict.rule, kind: verdict.kind } }
    return await performVerdict(
      contextOf({
        deps,
        decisionId: claim.id,
        trigger,
        snapshot,
        draft,
        // The rule's own answer, kept on the claim so a conclusion that replaces it carries the
        // pre-rewrite judgement in `produced.actionRewrite` (M4 C-M4-24).
        judgement: judged.judgement
      }),
      verdict
    )
  } catch (error) {
    // A judgement or an action that threw is a person's problem, never a silent `wait` (design §5).
    return await recordFailure(deps, claim.id, trigger, error, judged)
  }
}

/** The claim, with the task the trigger's run belongs to so a task-scoped veto has a scope. */
function claimOf(
  deps: RouterDeps,
  trigger: RouterTrigger
): ReturnType<LedgerStore['claimTrigger']> {
  const taskId = claimTaskId(deps.store, trigger)
  return deps.store.claimTrigger({
    projectId: trigger.projectId,
    taskId,
    runId: trigger.kind === 'run-ended' ? trigger.runId : null,
    triggerId: trigger.id,
    inputJson: JSON.stringify(decisionInputOf(trigger, taskId))
  })
}

/**
 * The task a decision is about: the run's task for a run-ended trigger, and for a person's answer
 * the card's own subject — a card is addressed as `event:<id>`, so reading its `targetId` as a run id
 * would find nothing and leave the decision without the task it judged.
 */
function claimTaskId(store: LedgerStore, trigger: RouterTrigger): string | null {
  if (trigger.kind === 'run-ended') {
    return store.getRun(trigger.runId)?.taskId ?? null
  }
  if (trigger.kind !== 'human-action') {
    return null
  }
  const cardId = cardIdOf(trigger.targetId)
  const card = cardId === null ? null : store.getProjectEvent(cardId)
  return card === null ? (store.getRun(trigger.targetId)?.taskId ?? null) : card.taskId
}

/** What the trigger carried, copied into the decision so a replay needs no other row. */
function decisionInputOf(
  trigger: RouterTrigger,
  taskId: string | null
): { message: string; runIds: string[]; taskIds: string[] } {
  return {
    message: trigger.kind === 'message' ? trigger.text : '',
    runIds: trigger.kind === 'run-ended' ? [trigger.runId] : [],
    taskIds: taskId === null ? [] : [taskId]
  }
}

/**
 * The plan the judgement reads. Only a message (or an approval of one) has one: an approval reuses
 * the plan its card carries, because a person approved *that* plan and a fresh draft would silently
 * change what they approved.
 */
async function draftOf(deps: RouterDeps, trigger: RouterTrigger): Promise<DraftPlan | null> {
  // A look is never drafted (M5 §4.1): its goal and acceptance are fixed in the template, and a
  // model call here would spend up to two minutes replacing words the rule already chose.
  if (trigger.kind === 'external' && trigger.source === LOOK_AROUND_SOURCE) {
    return null
  }
  // A message and an external event both say what to do; C-M4-10 gives them the same drafter so a
  // GitHub failure and a typed request cannot produce two different kinds of plan.
  if (trigger.kind === 'message' || trigger.kind === 'external') {
    return await deps.draftPlan(trigger)
  }
  if (trigger.kind === 'human-action' && trigger.action === 'approve-dispatch-once') {
    return planOfCard(deps.store, trigger.targetId)
  }
  return null
}

/** The plan a card carries, or null when the card or its plan cannot be read: the approval escalates. */
function planOfCard(store: LedgerStore, targetId: string): DraftPlan | null {
  const match = /^(?:event:)?(\d+)$/.exec(targetId)
  const card = match === null ? null : store.getProjectEvent(Number(match[1]))
  if (card === null) {
    return null
  }
  try {
    const plan = (JSON.parse(card.payload) as { plan?: unknown }).plan
    if (typeof plan !== 'object' || plan === null) {
      return null
    }
    const { goal, acceptance, agent } = plan as Record<string, unknown>
    if (typeof goal !== 'string' || agent !== 'claude') {
      return null
    }
    const criteria = (acceptance as { criteria?: unknown } | null)?.criteria
    const readonly = (acceptance as { readonly?: unknown } | null)?.readonly
    if (!Array.isArray(criteria) || !criteria.every((entry) => typeof entry === 'string')) {
      return null
    }
    if (typeof readonly !== 'boolean') {
      return null
    }
    // The card's subject travels with its plan: approving it dispatches that task, not a new one,
    // and keeps the attempt chain the card was raised about (design §2.2).
    const attemptOf = (plan as { attemptOf?: unknown }).attemptOf
    return {
      goal,
      acceptance: { criteria, readonly },
      agent: 'claude',
      taskId: card.taskId,
      ...(typeof attemptOf === 'string' || attemptOf === null ? { attemptOf } : {})
    }
  } catch {
    return null
  }
}

/**
 * A claim whose dispatch already produced its run: the ledger says the action happened, so the
 * decision is completed from that run rather than dispatched a second time. The snapshot is read
 * again rather than left empty: the decision's recorded input must be the one that was judged, and an
 * empty one would make `--verify` report a mismatch for a snapshot that was in fact readable.
 */
async function completeClaim(
  deps: RouterDeps,
  decisionId: number,
  trigger: RouterTrigger,
  run: Pick<StewardRunSummary, 'id' | 'taskId' | 'agent' | 'agentArgs' | 'worktreeId' | 'attemptOf'>
): Promise<SubmitOutcome> {
  const probe = await snapshotOf(deps, trigger)
  const claim: ClaimFacts = {
    deps,
    decisionId,
    trigger,
    snapshot: probe,
    draft: null,
    // This claim settles as a dispatch although it never reached `evaluate`; the rule's own answer
    // over the snapshot the decision records is what `--verify` will recompute, so it is recorded
    // beside the conclusion (M4 C-M4-24).
    ...(probe === null ? {} : { judgement: judgeNow({ snapshot: probe, trigger, draft: null }) })
  }
  const task = deps.store.listTasks().find((candidate) => candidate.id === run.taskId) ?? null
  const acceptance = task === null ? null : planOf(task)
  const argv = splitAgentArgs(run.agentArgs)
  const effective = argv.ok ? permissionEffectiveFromArgv(argv.tokens) : 'unknown'
  conclude(claim, {
    rule: 'dispatch-task',
    verdictKind: 'dispatch',
    reason: 'the dispatch this claim asked for already produced its run',
    produced: {
      dispatch: {
        runId: run.id,
        taskId: run.taskId,
        goal: task?.goal ?? '',
        readonly: acceptance?.readonly ?? false,
        agent: run.agent,
        worktreeId: run.worktreeId,
        permission: {
          // The level the argv asked for, read back rather than assumed: `default` is the strict one.
          requested: effective === 'default' ? 'restricted' : 'standard',
          effective,
          enforced: false
        },
        ...(acceptance === null ? {} : { acceptance }),
        attemptOf: run.attemptOf
      }
    }
  })
  return { handled: true, decisionId, rule: 'dispatch-task', stage: 'applied' }
}

/**
 * Two dedupe keys spell "an admission was deferred" (N2, kept as they are): with a task,
 * `admission:<taskId>` is the queue position's own record, written by the runner and by the
 * unstarted-run repair; without one, `admission:<runId>` (dispatch-task) names the run the host held
 * back before any task id existed. Re-keying either would stop deduping the rows already written.
 */
/** What one verdict's action is handed. */
function contextOf(claim: Claim & { snapshot: RouterSnapshot }): ActionContext {
  const facts: ClaimFacts = claim
  return {
    deps: claim.deps,
    decisionId: claim.decisionId,
    trigger: claim.trigger,
    snapshot: claim.snapshot,
    draft: claim.draft,
    conclude: (conclusion) => conclude(facts, conclusion),
    card: (input) => writeCard(facts, input),
    silentDeferral: (input) =>
      claim.deps.store.appendProjectEventOnce({
        projectId: claim.trigger.projectId,
        kind: 'admission-deferred',
        dedupeKey: `admission:${input.taskId}`,
        payload: JSON.stringify({ retryAt: input.retryAt }),
        runId: input.runId,
        taskId: input.taskId
      }),
    fail: (detail, runId, taskId) => failClaim(facts, detail, runId, taskId),
    failSkipCard: (detail, runId, taskId) =>
      failClaim(facts, detail, runId, taskId, { writeCard: false })
  }
}
/** What `evaluate` was given and answered: the failure path records it so `--verify` can rejudge. */
type JudgedInputs = {
  snapshot: RouterSnapshot
  draft: DraftPlan | null
  judgement: { rule: string; kind: string }
}

/** A judgement or action that threw: the decision is settled as a failure and a person is told. */
async function recordFailure(
  deps: RouterDeps,
  decisionId: number,
  trigger: RouterTrigger,
  error: unknown,
  judged: JudgedInputs | null = null
): Promise<SubmitOutcome> {
  // The message is the operator's: it can carry paths, tokens and the shell text of whatever threw,
  // and the card's detail reaches the renderer. The card and the decision both get a stable
  // sentence; the exception itself is logged whole, where only the local log sees it.
  console.error(`[steward] the router failed to judge ${trigger.id}:`, error)
  // The failure path keeps what the judgement had: without it the decision records `draft: null`
  // and no judgement, and `--verify` rejudges a plan the router never used and calls the recorded
  // failure a rewrite it cannot explain (M4 C-M4-24, codex round 1 #8).
  const snapshot = judged?.snapshot ?? (await snapshotOf(deps, trigger))
  const detail = 'the router failed before it could decide'
  const claim: ClaimFacts = {
    deps,
    decisionId,
    trigger,
    snapshot,
    draft: judged?.draft ?? null,
    ...(judged === null ? {} : { judgement: judged.judgement })
  }
  failClaim(claim, detail, triggerRunId(deps.store, trigger), claimTaskId(deps.store, trigger))
  return { handled: true, decisionId, rule: 'escalate-ambiguous', stage: 'failed' }
}

/** The run a trigger is about, when it is about one at all: the run it names, or the card's run. */
function triggerRunId(store: LedgerStore, trigger: RouterTrigger): string | null {
  if (trigger.kind === 'run-ended') {
    return trigger.runId
  }
  if (trigger.kind !== 'human-action') {
    return null
  }
  const cardId = cardIdOf(trigger.targetId)
  return cardId === null
    ? (store.getRun(trigger.targetId)?.id ?? null)
    : (store.getProjectEvent(cardId)?.runId ?? null)
}

function noop(): void {
  // The chain's tail only has to exist; a failure is reported to the caller, not here.
}

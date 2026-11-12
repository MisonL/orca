import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { permissionEffectiveFromArgv } from '../dispatch/dispatch-plan'
import { splitAgentArgs } from '../recovery/plan-recovery'
import { evaluate } from './evaluate'
import { planOf, queueRetryAt, type DraftPlan, type RouterSnapshot } from './rules'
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
  if (!claim.claimed && claim.stage === 'applied') {
    return { handled: false, decisionId: claim.id, reason: 'already-settled' }
  }
  try {
    const produced = deps.store.findRunByDecisionId(claim.id)
    if (produced !== null && produced.ptyId !== '') {
      return completeClaim(deps, claim.id, trigger, produced)
    }
    // A run the dispatch booked and never spawned is not a dispatch: completing it as one would tell
    // the replay a run started and lose the queue position the host deferred. What the ledger holds
    // about that attempt is what gets recorded.
    if (produced !== null) {
      return completeUnstarted(deps, claim.id, trigger, produced)
    }
    const draft = await draftOf(deps, trigger)
    const snapshot = deps.snapshot(trigger)
    const verdict = evaluate(snapshot, trigger, draft)
    return await performVerdict(
      contextOf({ deps, decisionId: claim.id, trigger, snapshot, draft }),
      verdict
    )
  } catch (error) {
    // A judgement or an action that threw is a person's problem, never a silent `wait` (design §5).
    return recordFailure(deps, claim.id, trigger, error)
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
  if (trigger.kind === 'message') {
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
 * A claim whose dispatch booked a run that never spawned. Nothing is dispatched a second time, and the
 * attempt is not reported as a start: the two honest endings are "the host deferred it" — read from the
 * silence-marked project event the dispatch wrote, and recorded as the queue position it is — and
 * "the launch failed", which is a person's question about the run, not a dispatch.
 */
function completeUnstarted(
  deps: RouterDeps,
  decisionId: number,
  trigger: RouterTrigger,
  run: Pick<StewardRunSummary, 'id' | 'taskId' | 'attemptOf'>
): SubmitOutcome {
  const claim: ClaimFacts = {
    deps,
    decisionId,
    trigger,
    snapshot: snapshotOf(deps, trigger),
    draft: null
  }
  const deferred = admissionDeferralOf(deps.store, trigger.projectId, run.id)
  if (deferred === undefined) {
    failClaim(
      claim,
      'the dispatch booked this run and never started it; the launch recorded no reason',
      run.id,
      run.taskId
    )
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

/**
 * A claim whose dispatch already produced its run: the ledger says the action happened, so the
 * decision is completed from that run rather than dispatched a second time. The snapshot is read
 * again rather than left empty: the decision's recorded input must be the one that was judged, and an
 * empty one would make `--verify` report a mismatch for a snapshot that was in fact readable.
 */
function completeClaim(
  deps: RouterDeps,
  decisionId: number,
  trigger: RouterTrigger,
  run: Pick<StewardRunSummary, 'id' | 'taskId' | 'agent' | 'agentArgs' | 'worktreeId' | 'attemptOf'>
): SubmitOutcome {
  const claim: ClaimFacts = {
    deps,
    decisionId,
    trigger,
    snapshot: snapshotOf(deps, trigger),
    draft: null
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
    fail: (detail, runId, taskId) => failClaim(facts, detail, runId, taskId)
  }
}

/** A judgement or action that threw: the decision is settled as a failure and a person is told. */
function recordFailure(
  deps: RouterDeps,
  decisionId: number,
  trigger: RouterTrigger,
  error: unknown
): SubmitOutcome {
  const snapshot = snapshotOf(deps, trigger)
  const detail = `the router failed: ${errorMessage(error)}`
  const claim: ClaimFacts = { deps, decisionId, trigger, snapshot, draft: null }
  failClaim(claim, detail, triggerRunId(deps.store, trigger), claimTaskId(deps.store, trigger))
  return { handled: true, decisionId, rule: 'escalate-ambiguous', stage: 'failed' }
}

/** The snapshot, or null when reading the ledger fails: the failure is reported, not swallowed. */
function snapshotOf(deps: RouterDeps, trigger: RouterTrigger): RouterSnapshot | null {
  try {
    return deps.snapshot(trigger)
  } catch {
    return null
  }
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function noop(): void {
  // The chain's tail only has to exist; a failure is reported to the caller, not here.
}

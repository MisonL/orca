import type { RouterRule } from '../../../shared/steward-m3-types'
import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import type { LedgerStore } from '../ledger/store'
import type { StewardProjectEvent, StewardRunSummary } from '../ledger/types'
import { hasEnded } from './rules'
import { cardIdOf, outcomeOf, type CardKind, type HumanActionCall } from './runner-context'

/**
 * The seven answers a card offers, and the one consumer each has (design §2.4). Every answer that
 * changes the ledger does it in one commit (`answerPending`: the `human-action` event, the card's
 * handled marker, the decision and the optional outcome), and an answer that asks for more work
 * becomes one more trigger — `evaluate` decides what that means, this file does not.
 */
export async function performHumanAction(input: HumanActionCall): Promise<void> {
  switch (input.action) {
    case 'accept-output':
      return acceptOutput(input)
    case 'redo-output':
      return await redoOutput(input)
    case 'acknowledge':
      return acknowledge(input)
    case 'retry-once':
      return await retryOnce(input)
    case 'approve-dispatch-once':
      return await approveDispatch(input)
    case 'reject-dispatch':
      return rejectDispatch(input)
    case 'stop-run':
      return await stopRun(input)
  }
}

/** "Accept the output": the one answer that means done, recorded with its decision in one commit. */
function acceptOutput(input: HumanActionCall): void {
  // The answer belongs to the card that asked it — an old `interrupted` card for the same run must
  // not consume the `evidence-passed` one a person still has to answer. Asked before the card's run
  // is looked up, so a wrong-kind card is refused for the reason that is actually true.
  const card = requireCardOfKind(input, 'accept-output', 'evidence-passed')
  const run = runOfCard(input, card)
  // `accepted` follows `evidence-passed` and nothing else (design §2.3): a run still in flight has no
  // output to accept, and a run the judge rejected must not reach `accepted` through a stale card.
  requireAcceptableEvidence(input.deps.store, run)
  input.deps.store.answerPending({
    eventId: card.id,
    action: 'accept-output',
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId }),
    outcome: outcomeOf(run, 'accepted', 'human:accept-output', 'a person accepted the output')
  })
}

/** The run a person may accept: one that ended, whose stored conclusion is the passing one. */
function requireAcceptableEvidence(store: LedgerStore, run: StewardRunSummary): void {
  if (!hasEnded(run)) {
    throw new Error(
      `steward router refuses accept-output for run ${run.id}: it has not ended, so it has no output to accept`
    )
  }
  if (store.getOutcome(run.id)?.outcome !== 'evidence-passed') {
    throw new Error(
      `steward router refuses accept-output for run ${run.id}: its evidence has not passed`
    )
  }
}

/**
 * "Redo with feedback": the old run's conclusion is reversed in the same commit that records the
 * answer (the only path allowed to leave `evidence-passed`), and the next attempt is a judgement of
 * its own — which is where the feedback reaches the worker, through the goal.
 */
async function redoOutput(input: HumanActionCall): Promise<void> {
  // Only the evidence-passed card asks for a redo, and a redo reverses that run's conclusion: an
  // `interrupted` card is about a run that is still in flight, whose outcome must stay unset (§2.3)
  // so M1 can restore it, and a failure card's run is `failed` — neither may be rejected here.
  const card = requireCardOfKind(input, 'redo-output', 'evidence-passed')
  const run = runOfCard(input, card)
  input.deps.store.answerPending({
    eventId: card.id,
    action: 'redo-output',
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId }),
    ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
    outcome: outcomeOf(
      run,
      'rejected',
      'human:redo-output',
      input.feedback ?? 'a person asked for the work to be redone'
    )
  })
  await submitAgain(input, card, run, 'redo-output')
}

/** "Mark handled": the card is consumed and nothing is concluded about the run. */
function acknowledge(input: HumanActionCall): void {
  input.deps.store.answerPending({
    eventId: requireCard(input.deps.store, input.targetId).id,
    action: 'acknowledge'
  })
}

/** "Retry once": a new attempt replaces the run the card is about; the run itself is not touched. */
async function retryOnce(input: HumanActionCall): Promise<void> {
  const card = requireCardOfKinds(input, 'retry-once', ['router-error', 'interrupted'])
  const run = runOfCard(input, card)
  input.deps.store.answerPending({
    eventId: card.id,
    action: 'retry-once',
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId })
  })
  await submitAgain(input, card, run, 'retry-once')
}

/** "Approve this one dispatch": the plan on the card is dispatched as it stands, never re-drafted. */
async function approveDispatch(input: HumanActionCall): Promise<void> {
  const card = requireCardOfKind(input, 'approve-dispatch-once', 'decision-pending')
  input.deps.store.answerPending({
    eventId: card.id,
    action: 'approve-dispatch-once',
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId })
  })
  await input.submit({
    kind: 'human-action',
    id: `human:${String(card.id)}:approve-dispatch-once`,
    projectId: card.projectId,
    action: 'approve-dispatch-once',
    targetId: `event:${String(card.id)}`
  })
}

/**
 * "Reject" / "give up": the rule stops running automatically in the card's scope, and the card
 * closes. Which rule that is depends on the card, because the two cards ask different questions
 * (design §2.4): a decision-pending card asks "dispatch this?", so its answer vetoes `dispatch-task`;
 * a failure card asks "pick this up?", and giving up means the task stops being retried — it vetoes
 * `retry-run`. Both land in one commit (`rejectOnce`): a veto without a closed card would keep
 * asking the same question, and a closed card without the veto would let the rule run again.
 */
const REJECTION_RULE: Readonly<Partial<Record<CardKind, RouterRule>>> = {
  'decision-pending': 'dispatch-task',
  'router-error': 'retry-run'
}

function rejectDispatch(input: HumanActionCall): void {
  const card = requireCardOfKinds(input, 'reject-dispatch', ['decision-pending', 'router-error'])
  const rule = REJECTION_RULE[card.kind as CardKind]
  if (rule === undefined) {
    throw new Error(
      `steward router refuses reject-dispatch for card ${String(card.id)}: no rule to veto`
    )
  }
  input.deps.store.rejectOnce({
    projectId: card.projectId,
    rule,
    taskId: card.taskId,
    eventId: card.id
  })
}

/**
 * "Stop": only a run that is still in flight has anything to stop (an ended run's process fact is
 * nobody's to rewrite). The terminal is asked to stop first — a consumed card over a live process
 * would be worse than a stop whose card still asks.
 */
async function stopRun(input: HumanActionCall): Promise<void> {
  const run = input.deps.store.getRun(input.targetId)
  if (run === null || !IN_FLIGHT_RUN_STATES.has(run.state)) {
    return
  }
  const stopped = await input.deps.stopRun(run.id)
  if (stopped !== 'stopped') {
    return
  }
  const at = Date.now()
  input.deps.store.finishRun(run.id, 'needs-human', at, {
    kind: 'human-action',
    payload: JSON.stringify({ action: 'stop-run', targetId: run.id }),
    at
  })
  const card = cardOf(input.deps.store, input.targetId)
  if (card !== null) {
    input.deps.store.setProjectEventHandled(card.id, true)
  }
}

/** The trigger an answer becomes: the same card, one stable id, and the run it is about. */
async function submitAgain(
  input: HumanActionCall,
  card: StewardProjectEvent,
  run: StewardRunSummary,
  action: 'redo-output' | 'retry-once'
): Promise<void> {
  await input.submit({
    kind: 'human-action',
    id: `human:${String(card.id)}:${action}`,
    projectId: card.projectId,
    action,
    targetId: run.id
  })
}

/** The card an answer addresses: `event:<id>` (or a bare id); anything else names no card. */
function cardOf(store: LedgerStore, targetId: string): StewardProjectEvent | null {
  const id = cardIdOf(targetId)
  return id === null ? null : store.getProjectEvent(id)
}

/** The card an answer cannot do without; a target that is not a card is the caller's mistake. */
function requireCard(store: LedgerStore, targetId: string): StewardProjectEvent {
  const card = cardOf(store, targetId)
  if (card === null) {
    throw new Error(`steward router cannot find the card ${targetId}`)
  }
  return card
}

/**
 * The card an answer is reserved for. Each answer belongs to one kind of card (design §2.4), and a
 * view that offers one on another card is a mistake worth refusing by name rather than answering a
 * question the card never asked.
 */
function requireCardOfKind(
  input: HumanActionCall,
  action: string,
  kind: CardKind
): StewardProjectEvent {
  return requireCardOfKinds(input, action, [kind])
}

/** The same contract for an answer two kinds of card both offer. */
function requireCardOfKinds(
  input: HumanActionCall,
  action: string,
  kinds: readonly CardKind[]
): StewardProjectEvent {
  const card = requireCard(input.deps.store, input.targetId)
  if (!(kinds as readonly string[]).includes(card.kind)) {
    throw new Error(
      `steward router refuses ${action} for card ${String(card.id)}: it is a ${card.kind} card, not ${kinds.join(' or ')}`
    )
  }
  return card
}

/** The run the card is about; a run-scoped answer without one has nothing to record. */
function runOfCard(input: HumanActionCall, card: StewardProjectEvent): StewardRunSummary {
  const run = card.runId === null ? null : input.deps.store.getRun(card.runId)
  if (run === null) {
    throw new Error(`steward router cannot find the run of card ${String(card.id)}`)
  }
  return run
}

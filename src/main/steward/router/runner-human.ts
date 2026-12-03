import type { RouterRule } from '../../../shared/steward-m3-types'
import { emitStewardChanged } from '../ledger/change-notifier'
import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import type { LedgerStore } from '../ledger/store'
import type { StewardProjectEvent, StewardRunSummary } from '../ledger/types'
import { isImTriggerId } from '../triggers/origin-keys'
import { hasEnded } from './rules'
import { cardIdOf, outcomeOf, type CardKind, type HumanActionCall } from './runner-context'

/**
 * The seven answers a card offers, and the one consumer each has (design §2.4). Every answer that
 * changes the ledger does it in one commit (`answerPending`: the `human-action` event, the card's
 * handled marker, the decision and the optional outcome), and an answer that asks for more work
 * becomes one more trigger — `evaluate` decides what that means, this file does not.
 *
 * Every answer is also announced on the change feed once it has committed (§6.1's rule for writes:
 * whoever writes says so). The answering pane re-reads after its call returns, but the attention
 * badge and every paired reader hear only `steward:changed`, and four answers — accept, acknowledge,
 * reject, stop — write no judgement afterwards whose own emit would cover them.
 */
/** Work an answer queues but does not need done before it is recorded. */
type FollowUp = () => Promise<void>

export async function performHumanAction(input: HumanActionCall): Promise<void> {
  const followUp = await dispatchAnswer(input)
  const card = cardOf(input.deps.store, input.targetId)
  if (card !== null) {
    // Announced at the answer's commit, not after its follow-up work: `submitAgain` waits on the
    // router's serial queue, which any other judgement can hold, while the card is already
    // answered the moment `answerPending` commits. A failing follow-up still rejects to the caller.
    emitStewardChanged('decision', card.projectId)
  }
  // The answer is already committed; mirroring it to the IM chat it came from is best-effort and
  // must not hold the caller (a platform call can be slow) nor undo an answer on failure. A remote
  // answer names no decision, so the card's own record is what resolves it — and the resolution
  // itself reads the ledger, so it belongs inside this guard: an unreadable ledger must cost the
  // mirror, never the answer.
  if (input.deps.writeBackAnswer !== undefined) {
    try {
      const decisionId =
        input.decisionId ?? (card === null ? undefined : decisionOfCard(input.deps.store, card))
      if (decisionId !== undefined) {
        const outcome = input.deps.writeBackAnswer({
          decisionId,
          action: input.action
        })
        if (outcome !== undefined) {
          void outcome.catch((error: unknown) => {
            console.error('[steward] IM write-back after a human answer failed:', error)
          })
        }
      }
    } catch (error) {
      console.error('[steward] IM write-back after a human answer failed:', error)
    }
  }
  await followUp?.()
}

/** The answer itself; the announce is the caller's, so no path can write without one. */
async function dispatchAnswer(input: HumanActionCall): Promise<FollowUp | undefined> {
  switch (input.action) {
    case 'accept-output': {
      acceptOutput(input)
      return undefined
    }
    case 'redo-output':
      return await redoOutput(input)
    case 'acknowledge': {
      acknowledge(input)
      return undefined
    }
    case 'retry-once':
      return await retryOnce(input)
    case 'approve-dispatch-once': {
      await approveDispatch(input)
      return undefined
    }
    case 'reject-dispatch': {
      rejectDispatch(input)
      return undefined
    }
    case 'stop-run': {
      await stopRun(input)
      return undefined
    }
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
 *
 * The two halves are two commits, so a crash between them leaves the card answered and the redo
 * never submitted: the person sees a consumed card and no new attempt. Closing that window needs the
 * follow-up trigger to be durable before the answer lands (an outbox), which this build does not
 * have — it is recorded as a known gap rather than fixed by reordering, because the answer is what
 * writes the `decisionId` the trigger would have to name.
 */
async function redoOutput(input: HumanActionCall): Promise<FollowUp> {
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
  return () => submitAgain(input, card, run, 'redo-output')
}

/**
 * "Mark handled": the card is consumed and nothing is concluded about the run. Five cards offer it:
 * the two failure cards, the two stall cards and the budget card (§2.4 as amended in review 11A —
 * the budget card had no other consumer). The other three ask something only an accept / redo /
 * approve / stop answer settles, so acknowledging them would close a question unanswered.
 *
 * "Keep waiting" is the whole content of the answer: the `human-action` event it writes is a run
 * event, which moves the run's plate, so the progress watchdog's grace restarts from the person's
 * answer rather than from the alert nobody answered.
 */
function acknowledge(input: HumanActionCall): void {
  const card = requireCardOfKinds(input, 'acknowledge', [
    'router-error',
    'interrupted',
    'stalled',
    // The progress watchdog's alert offers the same two answers as the silence one (§2.4), because
    // it asks the same question: keep waiting, or stop it now.
    'progress-stalled',
    // The budget card has no other consumer (review 11A S6): acknowledging it is how the daily stop
    // leaves the queue without changing the day's budget.
    'budget-stop'
  ])
  input.deps.store.answerPending({
    eventId: card.id,
    action: 'acknowledge',
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId })
  })
}

/**
 * "Retry once": a new attempt replaces the run the card is about; the run itself is not touched.
 *
 * Same two-commit window as `redoOutput`: a crash after `answerPending` and before `submitAgain`
 * closes the card without ever asking for the attempt. Neither half can be merged into the other
 * (the trigger's id is the card's, and the card is consumed by the answer), so the gap stands.
 */
async function retryOnce(input: HumanActionCall): Promise<FollowUp> {
  const card = requireCardOfKinds(input, 'retry-once', ['router-error', 'interrupted'])
  const run = runOfCard(input, card)
  input.deps.store.answerPending({
    eventId: card.id,
    action: 'retry-once',
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId })
  })
  return () => submitAgain(input, card, run, 'retry-once')
}

/**
 * "Approve this one dispatch": the plan on the card is dispatched as it stands, never re-drafted.
 *
 * The dispatch is submitted first and the card answered second. This order is what makes a crash
 * between the two harmless: the trigger is claimed under a stable id, so clicking again is a
 * deduplicated no-op that only closes the card. Answering first would consume the card and leave
 * nothing to replay, losing an approval a person already gave.
 */
async function approveDispatch(input: HumanActionCall): Promise<void> {
  const card = requireCardOfKind(input, 'approve-dispatch-once', 'decision-pending')
  await input.submit({
    kind: 'human-action',
    id: `human:${String(card.id)}:approve-dispatch-once`,
    projectId: card.projectId,
    action: 'approve-dispatch-once',
    targetId: `event:${String(card.id)}`
  })
  input.deps.store.answerPending({
    eventId: card.id,
    action: 'approve-dispatch-once',
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId })
  })
}

/**
 * "Reject" / "give up": the rule stops running automatically in the card's scope, and the card
 * closes. Which rule that is depends on the card, because the two cards ask different questions
 * (design §2.4): a decision-pending card asks "dispatch this?", so its answer vetoes `dispatch-task`;
 * a failure card asks "pick this up?", and giving up means the task stops being retried — it vetoes
 * `retry-run`. Both land in one commit (`rejectOnce`): a veto without a closed card would keep
 * asking the same question, and a closed card without the veto would let the rule run again.
 *
 * The veto is written for the card's task only. A card about work that was never turned into a task
 * (a full-access message) has no task to scope it to, and `taskId: null` in the overrides table means
 * *the whole project* — writing that would stop every later automatic dispatch in it, far beyond the
 * one judgement the person refused. Such an answer still closes the card; there is simply no rule in
 * scope to veto.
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
  if (card.taskId === null) {
    // Nothing to scope the veto to: closing the card is the whole answer (see the note above).
    input.deps.store.answerPending({
      eventId: card.id,
      action: 'reject-dispatch',
      ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId })
    })
    return
  }
  input.deps.store.rejectOnce({
    projectId: card.projectId,
    rule,
    taskId: card.taskId,
    eventId: card.id
  })
}

/**
 * "Stop": only the three cards about a possibly-live run offer it (`interrupted`, `stalled`,
 * `progress-stalled`); any other card asking for a stop is a mistake, not a command. The card names
 * the run.
 *
 * The terminal is asked to stop before the card is consumed — a consumed card over a live process
 * would be worse than a stop whose card still asks — and a stop the runtime could not perform throws
 * rather than closing the card, so the person learns the run is still running.
 *
 * The run's `needs-human` is written before the answer: it is a process fact, and the answer's
 * `human-action` event is the record of who asked for it. A run that ended on its own while the card
 * was on screen reaches the same answer — satisfied by fact — and keeps the ending it has.
 */
async function stopRun(input: HumanActionCall): Promise<void> {
  const card = requireCardOfKinds(input, 'stop-run', ['interrupted', 'stalled', 'progress-stalled'])
  const run = runOfCard(input, card)
  if (IN_FLIGHT_RUN_STATES.has(run.state)) {
    const stopped = await input.deps.stopRun(run.id)
    if (stopped === 'failed') {
      throw new Error(
        `steward router could not stop run ${run.id}: the runtime did not accept the stop, so the card still asks`
      )
    }
    if (stopped === 'stopped') {
      input.deps.store.settleRunForHuman(run.id, Date.now())
    }
  }
  input.deps.store.answerPending({
    eventId: card.id,
    action: 'stop-run',
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId })
  })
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

/**
 * The decision a card answers back to: the escalation that wrote the card
 * (`produced.escalation.projectEventId`), or — for a card a run wrote, which carries no such link —
 * the dispatch decision that started that run (`produced.dispatch.runId`). An approved or retried
 * dispatch runs under `human:<cardId>:<action>`, so its IM identity is taken from the card it
 * answered. Newest escalation wins.
 */
function decisionOfCard(store: LedgerStore, card: StewardProjectEvent): number | undefined {
  // The page's window is enough for the card's own escalation record; the run's dispatch decision
  // gets a targeted query instead, because an active project can bury it past any fixed window.
  const recent = store.listDecisions({ projectId: card.projectId, limit: 50 })
  const escalation = imEscalationOf(recent, card.id)
  if (card.runId === null) {
    return escalation
  }
  let origin: number | undefined
  for (const decision of store.listDecisions({ projectId: card.projectId, runId: card.runId })) {
    // A card written by a run (evidence-passed, watchdog alerts) links to no escalation decision.
    // The dispatch decision that started the run is the durable link back to the IM message, and
    // it carries the run as `produced.dispatch.runId`.
    if (decision.produced?.dispatch?.runId !== card.runId) {
      continue
    }
    if (isImTriggerId(decision.triggerId)) {
      origin = decision.id
      continue
    }
    // An approved or retried dispatch runs under `human:<cardId>:<action>`; the IM identity lives
    // on the escalation decision that wrote that card.
    const humanCardId = /^human:(\d+):/.exec(decision.triggerId)?.[1]
    if (humanCardId !== undefined) {
      const fromCard = imEscalationOf(recent, Number(humanCardId))
      if (fromCard !== undefined) {
        origin = fromCard
      }
    }
  }
  return escalation ?? origin
}

/** The newest escalation decision for one card whose trigger was the IM message. */
function imEscalationOf(
  decisions: readonly {
    id: number
    triggerId: string
    produced: { escalation?: { projectEventId: number } } | null
  }[],
  eventId: number
): number | undefined {
  let found: number | undefined
  for (const decision of decisions) {
    if (
      decision.produced?.escalation?.projectEventId === eventId &&
      isImTriggerId(decision.triggerId)
    ) {
      found = decision.id
    }
  }
  return found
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
  // A card is answered once, and the refusal has to come before any side effect: an approval that
  // dispatched first and only then found the card already rejected would run the very dispatch a
  // person refused, and a stop that killed the process first would leave a dead run with no answer.
  if (card.handled) {
    throw new Error(
      `steward router refuses ${action} for card ${String(card.id)}: it has already been answered`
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

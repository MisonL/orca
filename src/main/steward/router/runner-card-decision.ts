/**
 * Which decision a card's answer belongs to (M4 §5.3 7H): the escalation that wrote the card, or
 * the IM decision behind the run that wrote it. Provenance, kept out of `runner-human.ts` so the
 * answering file stays about answers — the recorded links are the ledger's own, not a scan.
 */
import type { StewardDecision } from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import type { StewardProjectEvent } from '../ledger/types'
import { isImTriggerId } from '../triggers/origin-keys'

/**
 * The decision a card answers back to: the escalation that wrote the card
 * (`produced.escalation.projectEventId`), or the IM decision behind the run that wrote it. A run's
 * link is its `started` event (`payload.decisionId`), which every dispatch writes in the same
 * transaction as the run — so this works on ledgers written before this lookup existed and needs no
 * window over the project's decisions. An approved or retried dispatch is followed back through the
 * card it answered and the attempt it replaced. Newest escalation wins.
 */
export function decisionOfCard(store: LedgerStore, card: StewardProjectEvent): number | undefined {
  // The card records the decision that wrote it, so answering it does not depend on that decision
  // still being among the project's newest; a card written before the link existed falls back to
  // the page's window.
  const recent = store.listDecisions({ projectId: card.projectId, limit: 50 })
  const writer = writingDecisionOfCard(store, card)
  const escalation =
    writer !== null && isImTriggerId(writer.triggerId) ? writer.id : imEscalationOf(recent, card.id)
  if (card.runId === null) {
    return escalation
  }
  return escalation ?? imOriginOfRun(store, card.runId, recent)
}

/**
 * The IM decision behind a run: the decision that dispatched it, or the nearest one up the attempt
 * chain it replaces. Each hop is a `started` event naming its dispatch decision, so the walk is
 * bounded by the task's attempt history and never by how busy the project has been.
 */
function imOriginOfRun(
  store: LedgerStore,
  runId: string,
  recent: readonly StewardDecision[]
): number | undefined {
  const seen = new Set<string>()
  let current: string | null = runId
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    const decision = dispatchDecisionOfRun(store, current)
    if (decision === null) {
      return undefined
    }
    const origin = imOriginOfDecision(store, decision, recent)
    if (origin !== undefined) {
      return origin
    }
    const parent = decision.produced?.dispatch?.attemptOf
    current = typeof parent === 'string' ? parent : null
  }
  return undefined
}

/** The decision that produced a run: its `started` event names it, and `produced.dispatch` agrees. */
function dispatchDecisionOfRun(store: LedgerStore, runId: string): StewardDecision | null {
  const started = store.listEvents(runId).find((event) => event.kind === 'started')
  if (started === undefined) {
    return null
  }
  let decisionId: unknown
  try {
    decisionId = (JSON.parse(started.payload) as { decisionId?: unknown }).decisionId
  } catch {
    return null
  }
  if (typeof decisionId !== 'number') {
    return null
  }
  const decision = store.getDecision(decisionId)
  // The event and the record must agree: a decision that names another run is not this run's.
  return decision !== null && decision.produced?.dispatch?.runId === runId ? decision : null
}

/**
 * The IM decision a dispatch decision stands for: itself, or the card a person's answer named. A
 * card records the decision that wrote it, so an approval reaches the message that raised the card
 * wherever the card sits in the project's history; a card written before that link existed still
 * answers through the page's window.
 */
function imOriginOfDecision(
  store: LedgerStore,
  decision: StewardDecision,
  recent: readonly StewardDecision[]
): number | undefined {
  if (isImTriggerId(decision.triggerId)) {
    return decision.id
  }
  const humanCardId = /^human:(\d+):/.exec(decision.triggerId)?.[1]
  if (humanCardId === undefined) {
    return undefined
  }
  const card = store.getProjectEvent(Number(humanCardId))
  const writer = card === null ? null : writingDecisionOfCard(store, card)
  if (writer !== null && isImTriggerId(writer.triggerId)) {
    return writer.id
  }
  return imEscalationOf(recent, Number(humanCardId))
}

/** The decision a card's payload records as its writer, read back; null when it records none. */
function writingDecisionOfCard(
  store: LedgerStore,
  card: StewardProjectEvent
): StewardDecision | null {
  let decisionId: unknown
  try {
    decisionId = (JSON.parse(card.payload) as { decisionId?: unknown }).decisionId
  } catch {
    return null
  }
  return typeof decisionId === 'number' ? store.getDecision(decisionId) : null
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

/**
 * What an external event is allowed to do, decided before anything is dispatched (M4 §5.1):
 * written as one pure function so the rules — allow-list, per-chat rate, prerequisite gate, object
 * dedupe — are testable without a network, a ledger or a clock of their own.
 *
 * The order matters and is the design's (§5.3 信任边界, C-M4-21):
 * 1. a project the ledger does not hold, or one never opened for this source, is never run (C-M4-1);
 * 2. an account not on the project's allow-list is never run — "someone in the group said @steward"
 *    is not authorization (§5.3 #1);
 * 3. a chat that is over its per-minute share has the extra messages recorded, not run (#4);
 * 4. a missing prerequisite stops everything, whatever the event is (C-M4-21);
 * 5. an object that already has a task in flight is `merged` into it, and nothing new starts.
 *
 * The result never throws and never mutates: the caller records it and acts on it.
 */
import { missingPrerequisites } from './trigger-model'
import type { AvailablePrerequisites, ExternalEventState } from './trigger-model'

/** What the gate is told about the world at the moment the event arrives. */
export type AdmissionFacts = {
  /** Whether the ledger holds this project and it was opened for this source. */
  projectKnown: boolean
  /** Whether the sender is on this project's allow-list for this source. */
  senderAllowed: boolean
  /** How many events this chat already delivered in the current minute, before this one. */
  chatEventsThisMinute: number
  /** The capabilities this build has in place right now — or no record of it. */
  available: AvailablePrerequisites
  /** For a `merged` answer: the task already working on this object. */
  inFlightTaskId: string | null
}

/** Per-chat share: after this many events in one minute, the rest are recorded and not run. */
export const IM_CHAT_EVENTS_PER_MINUTE = 5

/** What the gate answered, and the state the event is recorded with. */
export type AdmissionDecision = { state: ExternalEventState }

/**
 * Decide one event. `inFlightTaskId` is only consulted when everything else passed: an unauthorized
 * sender's message must not be reported as "merged into a task" (that would claim work happened),
 * and a missing prerequisite must be the reason a person sees, not a quiet merge.
 */
export function admitEvent(facts: AdmissionFacts): AdmissionDecision {
  if (!facts.projectKnown) {
    return { state: { kind: 'skipped', reason: 'project-unknown' } }
  }
  if (!facts.senderAllowed) {
    return { state: { kind: 'skipped', reason: 'not-authorized' } }
  }
  if (facts.chatEventsThisMinute >= IM_CHAT_EVENTS_PER_MINUTE) {
    return { state: { kind: 'skipped', reason: 'rate-limited' } }
  }
  // "Not recorded" fails closed. An empty set would let an event dispatch behind nothing at all,
  // and the person who sees it would never learn which guarantee was absent (C-M4-21).
  if (!facts.available.known) {
    return { state: { kind: 'skipped', reason: 'prerequisite-missing' } }
  }
  if (missingPrerequisites(facts.available.available).length > 0) {
    return { state: { kind: 'skipped', reason: 'prerequisite-missing' } }
  }
  if (facts.inFlightTaskId !== null) {
    return { state: { kind: 'merged', into: facts.inFlightTaskId } }
  }
  return { state: { kind: 'accepted' } }
}

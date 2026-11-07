/**
 * 接班会's pure rule (§9): what happened since the person last looked, and whether that is worth a
 * card at all.
 *
 * The anchor is `lastSeenStewardAt`, written when the view is left. `0` means "never opened it", and
 * that case must not pretend to be history: it reads out what the ledger holds now instead. Only the
 * wording changes — a missing anchor can never change which rows exist.
 *
 * Health is silence (§6.5 / §7.4): when nothing happened and nothing waits, this returns `null` and
 * the view shows no briefing at all. There is deliberately no "all clear" sentence to return.
 */
import type { StewardProjectEventView, StewardRunView } from '../../../../shared/steward-view-types'
import { isPendingProjectEvent, isPendingRun } from './steward-view-types'

/** The run fields the briefing reads: the two lifecycle anchors and the decision predicate's pair. */
export type StewardBriefingRun = Pick<
  StewardRunView,
  'state' | 'handled' | 'startedAt' | 'endedAt' | 'updatedAt'
>

export type StewardBriefingProjectEvent = Pick<StewardProjectEventView, 'kind' | 'handled' | 'at'>

export type StewardBriefingSubject = {
  runs: readonly StewardBriefingRun[]
  projectEvents: Readonly<Record<string, readonly StewardBriefingProjectEvent[]>>
}

export type StewardBriefing = {
  /** No anchor yet: the pane says "the ledger holds this", never "while you were away". */
  firstVisit: boolean
  sessionsStarted: number
  sessionsEnded: number
  launchesFailed: number
  /** Decisions that appeared inside the window. */
  decisionsAppeared: number
  /** Everything still unanswered, however old — the count the badge shows. */
  waitingDecisions: number
}

/**
 * `null` when there is nothing to narrate. A first visit counts the whole ledger; a return counts
 * only what landed after the anchor.
 */
export function buildBriefing(
  subject: StewardBriefingSubject,
  lastSeenAt: number
): StewardBriefing | null {
  const firstVisit = lastSeenAt === 0
  const since = (at: number): boolean => firstVisit || at > lastSeenAt

  let sessionsStarted = 0
  for (const run of subject.runs) {
    if (since(run.startedAt)) {
      sessionsStarted += 1
    }
  }

  let sessionsEnded = 0
  for (const run of subject.runs) {
    if (run.endedAt !== null && since(run.endedAt)) {
      sessionsEnded += 1
    }
  }

  let launchesFailed = 0
  let decisionsAppeared = 0
  let waitingDecisions = 0
  for (const events of Object.values(subject.projectEvents)) {
    for (const event of events) {
      // A failed launch is an event whatever anyone did about it; only the decision view filters on
      // the answer. Counting answered failures as "still waiting" is what the handled check prevents.
      if (event.kind === 'launch-failed' && since(event.at)) {
        launchesFailed += 1
      }
      if (!isPendingProjectEvent(event)) {
        continue
      }
      waitingDecisions += 1
      if (since(event.at)) {
        decisionsAppeared += 1
      }
    }
  }
  for (const run of subject.runs) {
    if (!isPendingRun(run)) {
      continue
    }
    waitingDecisions += 1
    // Why `updatedAt`: the ledger has no separate "became a decision" column, and the decisions list
    // orders the same way (steward-decisions-model), so the two can never disagree about the newest.
    if (since(run.updatedAt)) {
      decisionsAppeared += 1
    }
  }

  if (
    sessionsStarted === 0 &&
    sessionsEnded === 0 &&
    launchesFailed === 0 &&
    decisionsAppeared === 0 &&
    waitingDecisions === 0
  ) {
    return null
  }

  return {
    firstVisit,
    sessionsStarted,
    sessionsEnded,
    launchesFailed,
    decisionsAppeared,
    waitingDecisions
  }
}

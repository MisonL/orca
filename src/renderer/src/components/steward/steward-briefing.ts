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
import type { StewardBudgetBasis } from '../../../../shared/steward-run-list-view-types'
import { isPendingProjectEvent, isPendingRun } from './steward-view-types'

/** The run fields the briefing reads: the two lifecycle anchors and the decision predicate's pair. */
export type StewardBriefingRun = Pick<
  StewardRunView,
  'state' | 'handled' | 'startedAt' | 'endedAt' | 'updatedAt'
>

export type StewardBriefingProjectEvent = Pick<StewardProjectEventView, 'kind' | 'handled' | 'at'>

export type StewardBriefingSubject = {
  /**
   * The display window: what the ledger pane lists. Everything narrated as *happened* (sessions
   * started or ended, launches that failed) is read from here.
   */
  runs: readonly StewardBriefingRun[]
  projectEvents: Readonly<Record<string, readonly StewardBriefingProjectEvent[]>>
  /**
   * §2.1: the uncapped pending read. "Still waiting" is a property of the whole ledger, not of a
   * display window — an old `needs-human` row or launch failure the window has moved past still
   * waits, and a briefing that counted from the window would go silently wrong about it.
   */
  pendingRuns: readonly StewardBriefingRun[]
  pendingProjectEvents: Readonly<Record<string, readonly StewardBriefingProjectEvent[]>>
  /**
   * §9: ended runs in the window whose budgets settled or will settle at the estimate. A standing
   * fact about accounting, not news — reported beside the briefing, never making silence speak.
   */
  unpricedEndedRuns: number
  /**
   * §9: how the judging host counts the day's budget, recorded by that host in the ledger. Null
   * means nobody recorded one, and the briefing makes no claim — the same rule as silence.
   */
  budgetBasis?: StewardBudgetBasis | null
}

export type StewardBriefing = {
  /** No anchor yet: the pane says "the ledger holds this", never "while you were away". */
  firstVisit: boolean
  sessionsStarted: number
  sessionsEnded: number
  launchesFailed: number
  /** Decisions that appeared inside the window. */
  decisionsAppeared: number
  /** Everything still unanswered, however old — the count the badge shows, from the pending read. */
  waitingDecisions: number
  /** §9: ended runs whose budgets settled or will settle at the estimate. */
  unpricedEndedRuns: number
  /** §9: the basis the judging host recorded; null when none was recorded. */
  budgetBasis: StewardBudgetBasis | null
}

/**
 * `null` when there is nothing to narrate. A first visit counts the whole ledger; a return counts
 * only what landed after the anchor. "Still waiting" is the one count that ignores the anchor and
 * the window: it is a fact about the queue, not about the gap.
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
  for (const events of Object.values(subject.projectEvents)) {
    for (const event of events) {
      // A failed launch is an event whatever anyone did about it; only the decision view filters on
      // the answer. Counting answered failures as "still waiting" is what the handled check prevents.
      if (event.kind === 'launch-failed' && since(event.at)) {
        launchesFailed += 1
      }
      // "Appeared" is windowed like every other happened-while-you-were-away line: it is news.
      if (isPendingProjectEvent(event) && since(event.at)) {
        decisionsAppeared += 1
      }
    }
  }
  for (const run of subject.runs) {
    if (!isPendingRun(run)) {
      continue
    }
    // Why `updatedAt`: the ledger has no separate "became a decision" column, and this line only
    // asks whether the decision is newer than the visit anchor. It is *not* the decisions pane's
    // ordering field — that one dates a run by `endedAt` (R22), which is the same moment in practice
    // but a different field; neither number is presented as the other's.
    if (since(run.updatedAt)) {
      decisionsAppeared += 1
    }
  }

  // "Still waiting" is counted from the pending read, never from the window: `needs-human` is
  // terminal and never deleted, so the window eventually stops holding decisions that still wait.
  let waitingDecisions = 0
  for (const events of Object.values(subject.pendingProjectEvents)) {
    for (const event of events) {
      if (isPendingProjectEvent(event)) {
        waitingDecisions += 1
      }
    }
  }
  for (const run of subject.pendingRuns) {
    if (isPendingRun(run)) {
      waitingDecisions += 1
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
    waitingDecisions,
    unpricedEndedRuns: subject.unpricedEndedRuns,
    budgetBasis: subject.budgetBasis ?? null
  }
}

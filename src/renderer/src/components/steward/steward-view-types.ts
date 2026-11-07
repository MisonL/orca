/**
 * Renderer-side Steward shapes plus the one pending-decision predicate.
 *
 * `isPendingDecision` is the single answer to "does the 待你拍板 list show this?". Task 7 (the
 * decisions pane) and Task 8 (the sidebar badge count) import it instead of re-deriving the rule,
 * so the count and the list can never disagree.
 *
 * M2 has two pending categories, and being *unanswered* is half of each:
 *  - a run in `needs-human` that no person has answered yet
 *  - a project event of kind `launch-failed` that no person has answered yet
 * A run the ledger moved to `needs-human` on boot (unknown liveness) reaches the first branch from
 * the run side; there is deliberately no third "system notice" category, because that would be a
 * second name for one fact. Answering is the v7 `handled` marker, and it is not a state change:
 * `needs-human` stays terminal, so `isPendingRun` must read both.
 */
import type {
  StewardErrorCode,
  StewardProjectEventKind,
  StewardProjectEventView,
  StewardRunView
} from '../../../../shared/steward-view-types'

/** The three top-level Steward tabs; mirrors `PersistedUIState['stewardActiveTab']`. */
export type StewardTab = 'briefing' | 'ledger' | 'decisions'

export const STEWARD_TABS: readonly StewardTab[] = ['briefing', 'ledger', 'decisions']

export function isStewardTab(value: unknown): value is StewardTab {
  return value === 'briefing' || value === 'ledger' || value === 'decisions'
}

/**
 * A ledger failure the view can name. `steward_read_failed` covers a rejected IPC call (no code
 * came back); the rest are the refusals `shared/steward-view-types` defines.
 */
export type StewardViewErrorCode = StewardErrorCode | 'steward_read_failed'

export function isPendingRunState(state: StewardRunView['state']): boolean {
  return state === 'needs-human'
}

/** The one kind a decision is ever about: a launch that failed before it became a run. */
export function isPendingProjectEventKind(kind: StewardProjectEventKind): boolean {
  return kind === 'launch-failed'
}

export function isPendingRun(run: Pick<StewardRunView, 'state' | 'handled'>): boolean {
  return isPendingRunState(run.state) && !run.handled
}

export function isPendingProjectEvent(
  event: Pick<StewardProjectEventView, 'kind' | 'handled'>
): boolean {
  return isPendingProjectEventKind(event.kind) && !event.handled
}

/** Runs and project events answer the same question through one entry point. */
export function isPendingDecision(
  subject:
    | Pick<StewardRunView, 'state' | 'handled'>
    | Pick<StewardProjectEventView, 'kind' | 'handled'>
): boolean {
  return 'state' in subject ? isPendingRun(subject) : isPendingProjectEvent(subject)
}

/** Count for the entry-tab rule, the decisions empty state and Task 8's badge. */
export function countPending(
  runs: readonly Pick<StewardRunView, 'state' | 'handled'>[],
  projectEvents: Readonly<
    Record<string, readonly Pick<StewardProjectEventView, 'kind' | 'handled'>[]>
  >
): number {
  let count = 0
  for (const run of runs) {
    if (isPendingRun(run)) {
      count += 1
    }
  }
  for (const events of Object.values(projectEvents)) {
    for (const event of events) {
      if (isPendingProjectEvent(event)) {
        count += 1
      }
    }
  }
  return count
}

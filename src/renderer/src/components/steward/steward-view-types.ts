/**
 * Renderer-side Steward shapes plus the one pending-decision predicate.
 *
 * `isPendingDecision` is the single answer to "does the 待你拍板 list show this?". Task 7 (the
 * decisions pane) and Task 8 (the sidebar badge count) import it instead of re-deriving the rule,
 * so the count and the list can never disagree.
 *
 * M2 has three pending categories; two exist today:
 *  - a run in `needs-human`
 *  - a project event of kind `launch-failed`
 * Task 7 adds the third (system notices for runs transferred to a person on first boot). Extend
 * `isPendingProjectEventKind` here, not inside the pane.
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

/** Task 7 adds the system-notice branch here so the badge and the list stay in step. */
export function isPendingProjectEventKind(kind: StewardProjectEventKind): boolean {
  return kind === 'launch-failed'
}

export function isPendingRun(run: Pick<StewardRunView, 'state'>): boolean {
  return isPendingRunState(run.state)
}

export function isPendingProjectEvent(event: Pick<StewardProjectEventView, 'kind'>): boolean {
  return isPendingProjectEventKind(event.kind)
}

/** Runs and project events answer the same question through one entry point. */
export function isPendingDecision(
  subject: Pick<StewardRunView, 'state'> | Pick<StewardProjectEventView, 'kind'>
): boolean {
  return 'state' in subject ? isPendingRun(subject) : isPendingProjectEvent(subject)
}

/** Count for the entry-tab rule, the decisions empty state and Task 8's badge. */
export function countPending(
  runs: readonly Pick<StewardRunView, 'state'>[],
  projectEvents: Readonly<Record<string, readonly Pick<StewardProjectEventView, 'kind'>[]>>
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

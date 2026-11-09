/**
 * Renderer-side Steward shapes plus the aggregations the view reads.
 *
 * The pending rules themselves live in `shared/steward-view-types` — one implementation for the main
 * process (which filters `onlyPending` reads with it), the CLI (which recomputes the same count, §5)
 * and this view (which counts and lists with it). This file only re-exports those rules under the
 * names the view already used, and folds them into the two aggregations below. A second copy of
 * `=== 'needs-human'` anywhere would let the badge and the list drift apart, so there is none.
 *
 * M2 has two pending categories, and being *unanswered* is half of each:
 *  - a run in `needs-human` that no person has answered yet
 *  - a project event of kind `launch-failed` that no person has answered yet
 * A run the ledger moved to `needs-human` on boot (unknown liveness) reaches the first branch from
 * the run side; there is deliberately no third "system notice" category, because that would be a
 * second name for one fact. Answering is the v7 `handled` marker, and it is not a state change:
 * `needs-human` stays terminal.
 */
import {
  isPendingProjectEventView,
  isPendingRunView,
  type StewardErrorCode,
  type StewardProjectEventView,
  type StewardRunView
} from '../../../../shared/steward-view-types'

export {
  isPendingProjectEventKind,
  isPendingProjectEventView as isPendingProjectEvent,
  isPendingRunState,
  isPendingRunView as isPendingRun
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

/** Runs and project events answer the same question through one entry point. */
export function isPendingDecision(
  subject:
    | Pick<StewardRunView, 'state' | 'handled'>
    | Pick<StewardProjectEventView, 'kind' | 'handled'>
): boolean {
  return 'state' in subject ? isPendingRunView(subject) : isPendingProjectEventView(subject)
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
    if (isPendingRunView(run)) {
      count += 1
    }
  }
  for (const events of Object.values(projectEvents)) {
    for (const event of events) {
      if (isPendingProjectEventView(event)) {
        count += 1
      }
    }
  }
  return count
}

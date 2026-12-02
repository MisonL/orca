/**
 * The one PR-refresh pacing instance (M4 §5.2), split from the coordinator so a host that only has
 * to *enter* the background budget — the steward's GitHub poll — does not also pull the coordinator's
 * PR client, queue and Electron surface into its import graph.
 */
import { PRRefreshPacing } from './pr-refresh-pacing'

export const prRefreshPacing = new PRRefreshPacing()

/** How long the poll must wait before it may take another background slot; `0` means now. */
export function stewardGithubBudgetDelayMs(): number {
  return prRefreshPacing.nextBudgetDelay()
}

/** Record that the poll actually started, so its call is counted against the same window. */
export function noteStewardGithubPollStart(): void {
  prRefreshPacing.noteBackgroundStart()
}

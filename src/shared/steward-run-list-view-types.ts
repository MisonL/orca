import type { StewardError, StewardRunView } from './steward-view-types'

/**
 * One window of runs (M2 §8), plus §9's honest count of the ones the ledger never priced.
 *
 * `unpricedEndedRuns` rides the same read on purpose: a host without transcript scanners records no
 * cost rows, and the briefing names that fallback from the ledger itself instead of asking the host
 * a second question about its own capabilities.
 */
export type StewardListRunsResult =
  | { runs: StewardRunView[]; unpricedEndedRuns: number }
  | StewardError

import type { StewardError, StewardRunView } from './steward-view-types'

/**
 * One window of runs (M2 §8), plus §9's count of budgets settled or settling at the estimate.
 *
 * `unpricedEndedRuns` rides the same read so missing or late cost rows are reflected by the
 * ledger's settlement figures, not inferred from the host's scanner capabilities.
 */
export type StewardListRunsResult =
  | { runs: StewardRunView[]; unpricedEndedRuns: number }
  | StewardError

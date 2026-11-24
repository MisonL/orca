import type { StewardError, StewardRunView } from './steward-view-types'

/**
 * Which reading the judging host's budget gate uses (M4 §9): session cost from the transcript
 * scanner, a token estimate when no transcript is available, or a plain run count on a host with
 * neither. The judging host records it in the ledger (`steward_control_state`), so a viewer process
 * that cannot see the owner's wiring still repeats the truth instead of guessing.
 */
export type StewardBudgetBasis = 'session' | 'tokens' | 'run-count'

/**
 * One window of runs (M2 §8), plus §9's count of budgets settled or settling at the estimate and
 * the basis the day is counted by.
 *
 * `unpricedEndedRuns` rides the same read so missing or late cost rows are reflected by the
 * ledger's settlement figures, not inferred from the host's scanner capabilities. `budgetBasis` is
 * null until a judging host records one: a reader makes no claim before that.
 */
export type StewardListRunsResult =
  | {
      runs: StewardRunView[]
      unpricedEndedRuns: number
      budgetBasis: StewardBudgetBasis | null
    }
  | StewardError

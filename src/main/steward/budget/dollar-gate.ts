/**
 * The dollar budget gate (M4 §9): a day's spending, read through whichever costing the build can
 * actually produce, compared against per-project and global caps.
 *
 * The design's default is **session cost** — the provider's own by-session figures. That reading
 * needs the transcript scanner, which lives in the desktop process; when it is not available the
 * design says, explicitly, to fall back to the **run count** and to say so. This module keeps that
 * fallback a fact in its answer (`basis`) rather than something a reader has to notice.
 *
 * The run count is a *hard* gate in every basis: a day that already started CAP runs is full even
 * when every one of them cost nothing — an unbounded number of free runs is still unbounded work.
 */

/** Which reading produced the spend figure; a card must quote it when it names dollars. */
export type BudgetBasis = 'session' | 'tokens' | 'run-count'

/** What today already holds, per scope. */
export type SpendFacts = {
  /** Runs started today in this scope, and in every scope. */
  projectRuns: number
  globalRuns: number
  /** Dollars from runs that could be priced; a floor, never an upper bound. */
  projectUsd: number
  globalUsd: number
  /** Runs of the day that could not be priced at all (a `usd` total is a floor by this many). */
  uncostedRuns: number
}

export type BudgetCaps = {
  projectRuns: number
  globalRuns: number
  /** Null means "no dollar cap": only the run count gates. */
  projectUsd: number | null
  globalUsd: number | null
}

/** Which scope refused, and what it saw: the figures a card quotes. */
export type BudgetRefusal =
  | { scope: 'global'; spent: number; cap: number; unit: 'runs' | 'usd' }
  | { scope: 'project'; spent: number; cap: number; unit: 'runs' | 'usd' }

export type BudgetAnswer =
  | { open: true; basis: BudgetBasis; remainingUsd: number | null }
  | { open: false; basis: BudgetBasis; refusal: BudgetRefusal }

/**
 * Decide whether one more start fits. Run counts are checked first — they are a hard gate under
 * every basis and do not depend on any cost data — and dollars only when the basis produced them.
 *
 * A dollar total that is a floor (some runs unpriced) is compared as a floor: refusing early is
 * safe, and letting a run through on a total that can only grow is the error that overspends.
 */
export function budgetAnswer(
  facts: SpendFacts,
  caps: BudgetCaps,
  basis: BudgetBasis
): BudgetAnswer {
  if (facts.globalRuns >= caps.globalRuns) {
    return {
      open: false,
      basis,
      refusal: { scope: 'global', spent: facts.globalRuns, cap: caps.globalRuns, unit: 'runs' }
    }
  }
  if (facts.projectRuns >= caps.projectRuns) {
    return {
      open: false,
      basis,
      refusal: { scope: 'project', spent: facts.projectRuns, cap: caps.projectRuns, unit: 'runs' }
    }
  }
  // `run-count` has no dollar figures to compare; adding them to a run-count gate would make the
  // gate stricter or looser depending on stale costs nobody asked it to read.
  if (basis === 'run-count') {
    return { open: true, basis, remainingUsd: null }
  }
  if (caps.globalUsd !== null && facts.globalUsd >= caps.globalUsd) {
    return {
      open: false,
      basis,
      refusal: { scope: 'global', spent: facts.globalUsd, cap: caps.globalUsd, unit: 'usd' }
    }
  }
  if (caps.projectUsd !== null && facts.projectUsd >= caps.projectUsd) {
    return {
      open: false,
      basis,
      refusal: { scope: 'project', spent: facts.projectUsd, cap: caps.projectUsd, unit: 'usd' }
    }
  }
  const remaining =
    caps.projectUsd === null ? null : Math.max(0, caps.projectUsd - facts.projectUsd)
  return { open: true, basis, remainingUsd: remaining }
}

/**
 * The basis this build can actually produce in the current process. The desktop has the transcript
 * scanner; a headless orcad does not, so it reads run counts — the design's stated fallback, said out
 * loud instead of assumed.
 */
export function budgetBasisFor(hasSessionScanner: boolean): BudgetBasis {
  return hasSessionScanner ? 'session' : 'run-count'
}

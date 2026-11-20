import type { StewardBudgetSettings } from '../../../shared/steward-settings-types'

/**
 * Where the dispatcher's dollar budget comes from (M4 §9): a settings block, read fresh on every
 * dispatch, turned into the one input `beginAttemptRun` claims against.
 *
 * Off unless someone turned it on. The design's defaults ($1 per attempt, $5 a day per project, $60
 * a day in total) are what an enabled block means when it names no numbers — but an absent block must
 * not silently start refusing dispatches for users who never asked for a dollar cap, so absence is
 * "no budget" and not "the defaults".
 */

/** The claim one dispatch makes, in the shape `BeginAttemptRunInput.budget` takes. */
export type BudgetPlan = {
  dayKey: string
  estimatedUsd: number
  projectUsdCap: number | null
  globalUsdCap: number | null
}

/** The design's figures (§9), used only inside a block that was explicitly enabled. */
export const DEFAULT_ESTIMATED_USD_PER_ATTEMPT = 1
export const DEFAULT_PROJECT_USD_CAP_PER_DAY = 5
export const DEFAULT_GLOBAL_USD_CAP_PER_DAY = 60

/**
 * The plan for one dispatch, or null when no budget is configured. `now` is the judgement's own
 * clock, so the day a decision is recorded for is the day it was judged in.
 */
export function budgetPlanOf(
  settings: StewardBudgetSettings | null | undefined,
  now: number
): BudgetPlan | null {
  if (settings === null || settings === undefined || settings.enabled !== true) {
    return null
  }
  return {
    dayKey: localDayKey(now),
    estimatedUsd: nonNegative(settings.estimatedUsdPerAttempt, DEFAULT_ESTIMATED_USD_PER_ATTEMPT),
    projectUsdCap: capOf(settings.projectUsdCapPerDay, DEFAULT_PROJECT_USD_CAP_PER_DAY),
    globalUsdCap: capOf(settings.globalUsdCapPerDay, DEFAULT_GLOBAL_USD_CAP_PER_DAY)
  }
}

/**
 * The day's key in the operator's own timezone, `YYYY-MM-DD`: the same day boundary `startOfDay`
 * uses for the run counts, so the two gates turn over together.
 */
export function localDayKey(now: number): string {
  const date = new Date(now)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

/** A finite, non-negative number, or the default: a garbage setting must not make the gate guess. */
function nonNegative(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/** `null` is a deliberate "no cap"; an absent or nonsense value takes the design's figure. */
function capOf(value: number | null | undefined, fallback: number): number | null {
  if (value === null) {
    return null
  }
  return nonNegative(value, fallback)
}

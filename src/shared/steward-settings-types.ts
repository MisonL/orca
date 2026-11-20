/** Steward-specific settings; optional so older profiles ignore them. */
export type StewardSettings = {
  /** Hides the Steward sidebar button; the view stays reachable by keyboard and notification. Defaults on. */
  showStewardButton?: boolean
  /**
   * The dollar budget the dispatcher claims against (M4 §9). Absent means no budget: nothing is
   * reserved and only the M3 run counts gate. Present with `enabled: true`, every dispatch claims
   * its estimate inside the dispatch transaction, and a day that reaches a cap refuses to start.
   */
  stewardBudget?: StewardBudgetSettings
}

/**
 * The dollar budget as a person configures it; every field optional, and absence inside an enabled
 * block keeps §9's figure. The block's own presence is what turns the gate on: a profile that never
 * mentions it must not start refusing dispatches nobody asked to cap.
 */
export type StewardBudgetSettings = {
  /** The master switch: a block that does not enable itself never refuses a dispatch. */
  enabled?: boolean
  /** What one attempt is assumed to cost, charged to the day when the attempt is booked. */
  estimatedUsdPerAttempt?: number
  /** A project's daily cap; `null` disables that check. Defaults to §9's $5. */
  projectUsdCapPerDay?: number | null
  /** The account's daily cap; `null` disables that check. Defaults to §9's $60. */
  globalUsdCapPerDay?: number | null
}

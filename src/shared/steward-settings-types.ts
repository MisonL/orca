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
  /**
   * Which GitHub repositories the steward polls (M4 §5.2), and for which project each one's events
   * are work. Absent, or present without `enabled: true`, means the poll never runs — a profile that
   * never mentions it must not start calling GitHub on its own.
   */
  stewardGithub?: StewardGithubSettings
}

/** The GitHub poll as a person configures it; no settings UI yet, so this is edited in the profile. */
export type StewardGithubSettings = {
  /** The master switch: only this value turns polling on. */
  enabled?: boolean
  /** Minutes between polls; defaults to §5.2's 5 and is never allowed below 1. */
  pollMinutes?: number
  /**
   * The watched repositories. Each entry names the project its events belong to; a repository's own
   * identity includes its host, because `github.com/acme/app` and an enterprise GitHub's copy are
   * different repositories (§5.1).
   */
  watches?: StewardGithubWatch[]
}

export type StewardGithubWatch = {
  /** The steward project the events are work for; it must be a project the ledger holds. */
  projectId: string
  /** `[host/]owner/repo`; a bare `owner/repo` means `github.com`. */
  repo: string
  /** Whether failures on the default branch count as events. Defaults to true. */
  ci?: boolean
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

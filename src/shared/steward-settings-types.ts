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
  /**
   * The IM bots the steward listens to and writes back through (M4 §5.3). Absent, or present without
   * `enabled: true`, means no platform connection is opened. Secrets live in a separate 0600 file;
   * a connection names its entry by `credentialRef`.
   */
  stewardIm?: StewardImSettings
  /**
   * The daily read-only look (M5 §4.4). Absent, or present without `enabled: true`, means no look is
   * ever scheduled — a profile that never mentions it must not start runs on its own.
   */
  stewardLookAround?: StewardLookAroundSettings
}

/** The look-around block as a person configures it; the settings pane edits it (M5 §4.4). */
export type StewardLookAroundSettings = {
  /** The master switch: only this value schedules a look. */
  enabled?: boolean
  /** One look a day for now; `hourly6` is reserved and not implemented (§4.4). */
  cadence?: 'daily' | 'hourly6'
  /**
   * How long one look may stay awake before the pass stops it (M5 §4.5). Defaults to 10 and is
   * clamped to 5–60. A host whose model answers slowly — a relayed provider, a long system prompt —
   * needs a longer leash; a runaway look must still be bounded. The settings pane keeps editing the
   * switch only and preserves this field through its spread, so a profile can set it in JSON.
   */
  awakeCapMinutes?: number
}

/** The GitHub poll as a person configures it; the settings pane edits it (§5.2). */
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
  /**
   * Which issues count as events: an issue must carry at least one of these labels, compared
   * case-insensitively like GitHub's own label matching (a repository cannot hold two labels that
   * differ only by case). Absent or empty accepts every issue the queries already address to the
   * account. Labels are issue rules; CI events carry none. The rule runs on the poller's window
   * (each query's newest fifty), not inside the platform query.
   */
  labels?: string[]
  /**
   * Who may drive the steward through this watch: an issue's author must be one of these logins
   * (compared case-insensitively). Absent or empty accepts anyone the queries address to the
   * account. This is the GitHub half of §5.3 #1's allow-list, so a refused event is recorded and
   * visible, not silently dropped. CI events are exempt — their trust is the default branch itself.
   * Widening the list does not retroactively admit an event an earlier poll already recorded as
   * refused: a refusal stands until the issue itself changes (its updatedAt moves).
   */
  actors?: string[]
}

/** The platform's own account id shape; the kind is part of the identity, never inferred from value. */
export type ImPrincipalKind =
  | 'feishu-open-id'
  | 'wecom-userid'
  | 'dingtalk-staff-id'
  | 'dingtalk-sender-id'
  | 'slack-user-id'

/** The IM listen/write-back configuration as a person edits the profile. */
export type StewardImSettings = {
  /** The master switch: only this value opens any platform connection. */
  enabled?: boolean
  connections?: StewardImConnection[]
}

export type StewardImConnection = {
  /** Local, stable name for logs and cards; it is not a platform identity. */
  id: string
  source: 'feishu' | 'slack' | 'wecom' | 'dingtalk'
  transport:
    | 'feishu-long-connection'
    | 'slack-socket-mode'
    | 'wecom-long-connection'
    | 'wecom-callback'
    | 'dingtalk-stream'
  /** The platform tenant: Feishu tenant_key, Slack team id, WeCom/DingTalk configured corpId. */
  tenant: string
  /** The app/bot id: Feishu app_id, Slack bot user id, WeCom BotID, DingTalk chatbotUserId. */
  appId: string
  /** Entry name in `im-credentials.json`; the settings file never holds a secret. */
  credentialRef: string
  projects: StewardImProjectBinding[]
}

export type StewardImProjectBinding = {
  /** The steward project the events are work for; it must be a project the ledger holds. */
  projectId: string
  /** Exact platform conversation ids this project accepts; empty means none. Feishu `chat_id`
   * (`oc-…`), Slack channel/conversation (`C…`, DM `D…`), DingTalk `conversationId`, and WeCom
   * `chatid` (single chat: the other person's `userid`). Only WeCom keys a DM by the user. */
  chats: string[]
  /** Platform accounts allowed to drive the steward, compared as exact kind + value pairs. */
  allowFrom: { kind: ImPrincipalKind; value: string }[]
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

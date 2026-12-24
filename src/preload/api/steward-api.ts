import type {
  StewardAddNoteArgs,
  StewardChangedPayload,
  StewardGetRunArgs,
  StewardGetRunResult,
  StewardHumanActionArgs,
  StewardListDecisionsArgs,
  StewardListDecisionsResult,
  StewardListOutcomeRowsResult,
  StewardListOutcomesArgs,
  StewardListOutcomesResult,
  StewardListProjectEventsArgs,
  StewardListProjectEventsResult,
  StewardListProjectsResult,
  StewardListRunsArgs,
  StewardListRunsResult,
  StewardListTasksArgs,
  StewardListTasksResult,
  StewardRemoteAnswerResult,
  StewardRemoteControlResult,
  StewardRemoteReadResult,
  StewardSetDecisionHandledArgs,
  StewardSetProjectPermissionArgs,
  StewardSubmitMessageArgs,
  StewardWriteResult,
  StewardCreateScheduleArgs,
  StewardCreateScheduleResult,
  StewardListSchedulesArgs,
  StewardListSchedulesResult
} from '../../shared/steward-view-types'
import type {
  StewardClearLookAroundPauseArgs,
  StewardDismissSuggestionArgs,
  StewardListDismissedSuggestionsArgs,
  StewardListDismissedSuggestionsResult,
  StewardListSuggestionsArgs,
  StewardListSuggestionsResult,
  StewardLookStatusResult,
  StewardStartSuggestionResult,
  StewardSuggestionTargetArgs
} from '../../shared/steward-look-view-types'
import type { StewardRemoteControlArg } from '../../shared/steward-remote-types'

// The renderer's steward surface. The view shapes live in `shared/steward-view-types` so main,
// preload and the renderer share one contract; nothing here imports main-process code.
export type StewardApi = {
  /** Every project the ledger knows, in ledger order. Ordering by recent activity is the view's job. */
  listProjects: () => Promise<StewardListProjectsResult>
  /** One project's own events (permission changes, notes, launch failures), oldest first; payloads are always present. */
  listProjectEvents: (args: StewardListProjectEventsArgs) => Promise<StewardListProjectEventsResult>
  /** Sessions, most recently touched first. Sensitive launch fields are stripped unless opted in. */
  listRuns: (args?: StewardListRunsArgs) => Promise<StewardListRunsResult>
  /** 成果段 (§10): five-state projection over rows the ledger already holds. */
  listOutcomeRows: () => Promise<StewardListOutcomeRowsResult>
  /** One run plus its most recent events (payload hidden unless opted in). */
  getRun: (args: StewardGetRunArgs) => Promise<StewardGetRunResult>
  /** Record a project permission level; idempotent when the level is unchanged. */
  setProjectPermission: (args: StewardSetProjectPermissionArgs) => Promise<StewardWriteResult>
  /** Leave a note on a project. */
  addNote: (args: StewardAddNoteArgs) => Promise<StewardWriteResult>
  /**
   * §3.1.1: answer one decision with exactly one of `runId` / `projectEventId` (both or neither is
   * refused), or take the answer back with `handled: false`. The run's state never changes.
   */
  setDecisionHandled: (args: StewardSetDecisionHandledArgs) => Promise<StewardWriteResult>
  /**
   * M3 (R11-8): the router's judgements, newest `limit` (default and cap 50), oldest first. Recorded
   * text is masked unless `includeSensitive`; the snapshot copy never crosses IPC.
   */
  listDecisions: (args?: StewardListDecisionsArgs) => Promise<StewardListDecisionsResult>
  /** M3 (R11-7): hand one sentence to the router as a judgement of its own. */
  submitMessage: (args: StewardSubmitMessageArgs) => Promise<StewardWriteResult>
  /**
   * M3 (R11-5): answer one card. The router is the only consumer of the seven actions; a refusal
   * answers `steward_action_refused`, and a process with no router `steward_router_unavailable`.
   */
  humanAction: (args: StewardHumanActionArgs) => Promise<StewardWriteResult>
  /**
   * M3 (R11B-1): the ledger's tasks, optionally one project's, oldest first. `summary` is masked
   * unless `includeSensitive`; the acceptance text never crosses IPC.
   */
  listTasks: (args?: StewardListTasksArgs) => Promise<StewardListTasksResult>
  /**
   * M3 (R11B-2): the conclusions of the given runs, at most `OUTCOMES_READ_LIMIT` ids. A run with no
   * conclusion is absent from the answer; `evidenceJson` never crosses IPC.
   */
  listOutcomes: (args: StewardListOutcomesArgs) => Promise<StewardListOutcomesResult>
  /**
   * M4 §5.4: the project's timers, oldest first; `projectId` omitted lists every project's.
   */
  listSchedules: (args?: StewardListSchedulesArgs) => Promise<StewardListSchedulesResult>
  /**
   * M4 §5.4 / C-M4-3: create one timer. This is a desktop-local write — §6.2 keeps the remote write
   * surface at two methods — and the refusals are `steward_schedule_unreadable` (a key this build's
   * dialect does not read) and `steward_schedule_no_acceptance` (no task or no stated bar).
   */
  createSchedule: (args: StewardCreateScheduleArgs) => Promise<StewardCreateScheduleResult>
  /**
   * M5 §4.7: the open suggestions, newest first; `projectId` omitted lists every project's.
   */
  listSuggestions: (args?: StewardListSuggestionsArgs) => Promise<StewardListSuggestionsResult>
  /**
   * M5 §4.7: dismiss one open suggestion; a row that is not open answers `steward_suggestion_not_found`.
   * §4.10: an optional note rides along; a note the store refuses answers `steward_invalid_input`.
   */
  dismissSuggestion: (args: StewardDismissSuggestionArgs) => Promise<StewardWriteResult>
  /** M5 §4.10: the recent dismissals with their notes, newest first, capped by the handler. */
  listDismissedSuggestions: (
    args?: StewardListDismissedSuggestionsArgs
  ) => Promise<StewardListDismissedSuggestionsResult>
  /** M5 §4.7: start one open suggestion — the store answers the `ask` the compose pre-fills. */
  startSuggestion: (args: StewardSuggestionTargetArgs) => Promise<StewardStartSuggestionResult>
  /** M5 §4.6: every project's look facts (last look, streak, the pause the streak earned). */
  lookStatus: () => Promise<StewardLookStatusResult>
  /** M5 §4.6: a person re-opens a paused look; the pause and the streak it earned reset together. */
  clearLookAroundPause: (args: StewardClearLookAroundPauseArgs) => Promise<StewardWriteResult>
  /**
   * Daemon shape (§6.2/§6.4): read orcad's ledger through the paired connection. Only the four
   * `steward.read.*` methods are accepted; anything else answers `reachable: false`.
   */
  /**
   * Remote shape (§6.2/§6.4): read a steward on a named paired environment. Only the four
   * `steward.read.*` methods are accepted; anything else answers `reachable: false`.
   */
  remoteRead: (args: {
    environmentId: string
    method:
      | 'steward.read.summary'
      | 'steward.read.projects'
      | 'steward.read.decisions'
      | 'steward.read.outcomes'
    params?: { sinceAt?: number; limit?: number }
  }) => Promise<StewardRemoteReadResult>
  /** Remote shape: forward one card answer to that environment's steward. */
  remoteAnswer: (
    args: StewardHumanActionArgs & { environmentId: string }
  ) => Promise<StewardRemoteAnswerResult>
  /**
   * Remote shape (§8.2): pause or resume that environment's steward. The action lands in that
   * host's ledger; this machine's steward is untouched. `forbidden` means the pairing predates the
   * `steward-admin` grant — pair it again to grant it.
   */
  remoteControl: (args: {
    environmentId: string
    arg: StewardRemoteControlArg
  }) => Promise<StewardRemoteControlResult>
  /** Subscribe to ledger changes; the returned function unsubscribes. */
  onChanged: (callback: (payload: StewardChangedPayload) => void) => () => void
}

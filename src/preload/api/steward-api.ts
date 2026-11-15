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
  StewardSetDecisionHandledArgs,
  StewardSetProjectPermissionArgs,
  StewardSubmitMessageArgs,
  StewardWriteResult
} from '../../shared/steward-view-types'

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
  /** Subscribe to ledger changes; the returned function unsubscribes. */
  onChanged: (callback: (payload: StewardChangedPayload) => void) => () => void
}

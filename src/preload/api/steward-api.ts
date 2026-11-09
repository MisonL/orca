import type {
  StewardAddNoteArgs,
  StewardChangedPayload,
  StewardGetRunArgs,
  StewardGetRunResult,
  StewardListProjectEventsArgs,
  StewardListProjectEventsResult,
  StewardListProjectsResult,
  StewardListRunsArgs,
  StewardListRunsResult,
  StewardSetDecisionHandledArgs,
  StewardSetProjectPermissionArgs,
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
  /** Subscribe to ledger changes; the returned function unsubscribes. */
  onChanged: (callback: (payload: StewardChangedPayload) => void) => () => void
}

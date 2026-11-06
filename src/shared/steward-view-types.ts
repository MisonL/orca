/**
 * The renderer-visible steward shapes, as they cross IPC. They live in `shared` so the main-process
 * handlers, the preload bridge and the view all read one contract — and so preload never imports
 * main-process code.
 *
 * The fields the view must hide by default (`agentCommand` / `agentArgs` / `agentEnv` /
 * `launchCommand` / event `payload`) are optional: the main process leaves them out unless the
 * caller explicitly opts in (design §8, D-M2-4).
 */

/** Mirrors `RunState` in `src/main/steward/ledger/types.ts`; the view builder's return type keeps the two honest. */
export type StewardRunState =
  | 'launching'
  | 'running'
  | 'recovering'
  | 'finished'
  | 'failed'
  | 'needs-human'
  | 'archived'

/** Mirrors `StewardEvent['kind']` for the same reason: a kind added to the ledger must reach the view. */
export type StewardEventKind =
  | 'started'
  | 'prompt'
  | 'tool'
  | 'report'
  | 'human-input'
  | 'finished'
  | 'failed'
  | 'recovery'
  | 'archived'

export type StewardProjectEventKind = 'permission-changed' | 'note' | 'launch-failed'
export type StewardProjectKind = 'git' | 'folder'
export type StewardPermissionLevel = 'restricted' | 'standard' | 'full'

export type StewardRunView = {
  id: string
  state: StewardRunState
  taskId: string
  projectId: string
  ptyId: string
  worktreeId: string
  cwd: string
  updatedAt: number
  startedAt: number
  // Opt-in only, never stripped-in on the way out of the main process unless the caller asked.
  agentCommand?: string
  agentArgs?: string
  agentEnv?: Record<string, string>
  launchCommand?: string
}

export type StewardEventView = {
  id: number
  runId: string
  kind: StewardEventKind
  at: number
  payloadBytes: number
  payload?: string
}

export type StewardProjectView = {
  id: string
  worktreeId: string
  kind: StewardProjectKind
  permissionLevel: StewardPermissionLevel
  createdAt: number
}

export type StewardProjectEventView = {
  id: number
  projectId: string
  kind: StewardProjectEventKind
  at: number
  payloadBytes: number
  payload?: string
}

/** What `steward:changed` carries; `project` scope names the project whose events changed. */
export type StewardChangeScope = 'run' | 'project' | 'all'

export type StewardChangedPayload = {
  scope: StewardChangeScope
  projectId?: string
}

/**
 * A refusal, never a throw across the IPC boundary. The renderer distinguishes "the ledger is not
 * open" from "the query failed" by code and localizes the text itself (main returns no copy).
 */
export type StewardErrorCode =
  | 'steward_ledger_unavailable'
  | 'steward_ledger_unreadable'
  | 'steward_invalid_input'
  | 'steward_project_not_found'
  | 'steward_run_not_found'

export type StewardError = {
  error: { code: StewardErrorCode }
}

export type StewardListRunsArgs = {
  projectId?: string
  onlyOpen?: boolean
  includeSensitive?: boolean
  limit?: number
}

export type StewardListProjectEventsArgs = {
  projectId: string
  limit?: number
  includePayload?: boolean
}

export type StewardGetRunArgs = {
  runId: string
  includeSensitive?: boolean
}

export type StewardSetProjectPermissionArgs = {
  projectId: string
  level: StewardPermissionLevel
}

export type StewardAddNoteArgs = {
  projectId: string
  text: string
}

export type StewardListProjectsResult = { projects: StewardProjectView[] } | StewardError
export type StewardListRunsResult = { runs: StewardRunView[] } | StewardError
export type StewardGetRunResult = { run: StewardRunView; events: StewardEventView[] } | StewardError
export type StewardListProjectEventsResult = { events: StewardProjectEventView[] } | StewardError
export type StewardWriteResult = { ok: true } | StewardError

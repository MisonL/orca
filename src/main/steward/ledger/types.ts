/** Steward ledger entities: the durable, process-independent record of what the 7x24 steward was asked to do and what its agents are doing. */

/** `launching`/`recovering` are still open; `needs-human` and `archived` are terminal, and neither may re-enter the automatic recovery queue. */
export type RunState =
  | 'launching'
  | 'running'
  | 'recovering'
  | 'finished'
  | 'failed'
  | 'needs-human'
  | 'archived'

export type StewardProject = {
  id: string
  /** Orca workspace id, e.g. "<repoId>::<path>". */
  worktreeId: string
  kind: 'git' | 'folder'
  permissionLevel: 'restricted' | 'standard' | 'full'
  createdAt: number
}

export type StewardTask = {
  id: string
  projectId: string
  goal: string
  /** Acceptance criteria; drafted by the steward, editable by the user. */
  acceptance: string
  state: RunState
  createdAt: number
}

export type StewardRun = {
  id: string
  taskId: string
  /** v1 only launches claude. */
  agent: 'claude'
  /**
   * The binary that actually started (`launchConfig.agentCommand`), kept verbatim so recovery does
   * not have to assume `claude` is on PATH. Empty when the launch never named one.
   */
  agentCommand: string
  providerSessionId: string | null
  /** The exact command that took effect, including permission, model and effort flags. Display only: recovery rebuilds argv from the recipe. */
  launchCommand: string
  /** Launch arguments that took effect, without `--resume`; recovery appends the resume flag itself. */
  agentArgs: string
  /** Environment overrides that took effect at launch; recovery reapplies them. */
  agentEnv: Record<string, string>
  cwd: string
  /** Worktree path or remote host identifier. */
  environmentId: string
  /** Orca worktree this run was launched in, so recovery can put it back in the same workspace; empty means unknown (pre-v5). */
  worktreeId: string
  /** The daemon PTY session that is running this run; empty means unknown (pre-v4, or not recorded). Used to judge whether the process is still alive before deciding to recover. */
  ptyId: string
  state: RunState
  startedAt: number
  endedAt: number | null
}

/**
 * A run read back for inspection: the stored row plus the three facts a listing needs. `projectId`
 * comes from the run's task, `updatedAt` is the last moment the ledger recorded anything about the
 * run (its start, its end, or a state-change event), which is what "most recently touched" means
 * here, and `handled` says whether a person has looked at a decision this run was waiting on.
 */
export type StewardRunSummary = StewardRun & {
  projectId: string
  updatedAt: number
  /** Schema v7: the run's decision marker, as the view reads it (`handledAt !== null`). */
  handled: boolean
}

export type StewardEvent = {
  id: number
  runId: string
  kind:
    | 'started'
    | 'prompt'
    | 'tool'
    | 'report'
    | 'human-input'
    | 'finished'
    | 'failed'
    | 'recovery'
    /** A live run was superseded by a run that already owned the same provider session. */
    | 'archived'
    /** A person answered a blocked run (or took that answer back); the payload names the action. */
    | 'human-action'
  /** JSON string. */
  payload: string
  at: number
}

/**
 * Something the ledger recorded about a project as a whole rather than about one run: a permission
 * level change, a note left for the project, or a launch that failed before it could become a run.
 * These cannot live in `steward_events` — its `runId` is NOT NULL and none of them has a run — so
 * they have their own table since schema v6.
 */
export type StewardProjectEvent = {
  id: number
  projectId: string
  kind: 'permission-changed' | 'note' | 'launch-failed'
  /** JSON string, the same convention `StewardEvent.payload` follows. */
  payload: string
  at: number
  /**
   * Schema v7: whether a person has answered this event (a launch that failed before it became a
   * run is the kind a decision is about). Written by `setProjectEventHandled`; no extra event is
   * logged, because a fourth project-event kind would break the payload-by-construction argument.
   */
  handled: boolean
}

/** Steward ledger entities: the durable, process-independent record of what the 7x24 steward was asked to do and what its agents are doing. */

export type RunState = 'running' | 'finished' | 'failed' | 'needs-human'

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
  providerSessionId: string | null
  /** The exact command that took effect, including permission, model and effort flags. */
  launchCommand: string
  cwd: string
  /** Worktree path or remote host identifier. */
  environmentId: string
  state: RunState
  startedAt: number
  endedAt: number | null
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
  /** JSON string. */
  payload: string
  at: number
}

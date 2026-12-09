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
  /** Schema v8: how many attempts this task has spent. A run count, never a memory-only retry counter. */
  attemptCount: number
  /** Schema v8: `{criteria, readonly}` as the dispatcher declared it; `NULL` for tasks that predate v8. */
  acceptanceJson: string | null
  /** Schema v8: reserved for multi-step tasks, which M3 does not do. Never written yet. */
  parentTaskId: string | null
  /** Schema v8: reserved (schema §3 keeps M3's pending set on run and project-event rows). Never written yet. */
  handledAt: number | null
  /**
   * Schema v14: who created the task. `''` for everything that predates M5; `'look-around'` marks a
   * look (design §4.2). Written once at creation; retries inherit it from this row.
   */
  source: string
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
  /** Schema v8: the rejected run this attempt replaces; `NULL` for a task's first attempt. */
  attemptOf: string | null
  /** Schema v8: `git rev-parse HEAD` at dispatch, the base a run's change set is judged against. */
  baseSha: string | null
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
    /** Schema v8: one acceptance command the run executed through `orca steward verify`, with its real exit code. */
    | 'command'
    /** Schema v8: a `Bash` call that did not go through `steward verify`; the run is downgraded to `not-verified`. */
    | 'evidence-bypass'
    /**
     * M4: the watchdog stopped this run, not its agent (C-M4-22). The payload names which watchdog
     * (`silent` / `no-progress`) and why; the exit that follows reads it to settle `failed` rather
     * than as a clean end.
     */
    | 'watchdog-terminated'
  /** JSON string. */
  payload: string
  at: number
}

/**
 * Something the ledger recorded about a project as a whole rather than about one run: a permission
 * level change, a note left for the project, a launch that failed before it could become a run, or
 * (v8) one of the escalations that asks a person to act.
 * These cannot live in `steward_events` — its `runId` is NOT NULL and none of them has a run — so
 * they have their own table since schema v6.
 */
export type StewardProjectEvent = {
  id: number
  projectId: string
  kind:
    | 'permission-changed'
    | 'note'
    | 'launch-failed'
    /**
     * Schema v8, the six visible kinds: one per escalation class (design §2.4), never a state change
     * on a run. `runId`/`taskId`/`dedupeKey` on the row are what makes one card per thing.
     */
    | 'decision-pending'
    | 'evidence-passed'
    | 'budget-stop'
    | 'stalled'
    /**
     * M4: the progress watchdog's alert (C-M4-20) — the run keeps failing its commands. A card, not a
     * verdict: no state is written, and the run is only stopped if nothing new arrives before L.
     */
    | 'progress-stalled'
    | 'router-error'
    | 'interrupted'
    /** Schema v8: deferred at admission. Silent by design — it is not a pending decision. */
    | 'admission-deferred'
    /**
     * M4 §9: the boot sweep closed a reservation whose owner died without settling it. An audit
     * line, not a question — the money stays counted as spent, so there is nothing to answer.
     */
    | 'budget-reservation-reclaimed'
  /** JSON string, the same convention `StewardEvent.payload` follows. */
  payload: string
  at: number
  /**
   * Schema v7: whether a person has answered this event. Written by `setProjectEventHandled`; no
   * extra event is logged, because a project-event kind that recorded the answer would be a payload
   * shape nobody declared. Schema v8 keeps the same marker for every pending kind.
   */
  handled: boolean
  /** Schema v8: the run this event is about, when it is about one; `NULL` for project-wide events. */
  runId: string | null
  /** Schema v8: the task this event is about, when it is about one. */
  taskId: string | null
  /**
   * Schema v8: at most one event row per (projectId, dedupeKey) among non-NULL keys, enforced by the
   * partial unique index `steward_project_events_dedupe`. One card per thing, however often it is written.
   */
  dedupeKey: string | null
}

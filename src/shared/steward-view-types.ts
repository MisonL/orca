/**
 * The renderer-visible steward shapes, as they cross IPC. They live in `shared` so the main-process
 * handlers, the preload bridge and the view all read one contract — and so preload never imports
 * main-process code.
 *
 * The fields the view must hide by default (`agentCommand` / `agentArgs` / `agentEnv` /
 * `launchCommand` / run-event `payload`) are optional: the main process leaves them out unless the
 * caller explicitly opts in (design §8, D-M2-4). Project events are the exception: all three kinds
 * are non-sensitive by construction, so their payload is always returned.
 */
import type { TerminalExitCause } from './terminal/pty/lifecycle/terminal-exit-cause'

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
  | 'human-action'
  /** Schema v8: one acceptance command run through `orca steward verify`, with its real exit code. */
  | 'command'
  /** Schema v8: a `Bash` call that skipped `steward verify`; the run becomes `not-verified`. */
  | 'evidence-bypass'

/**
 * Schema v8. The six escalation kinds each own one pending-decision card (design §2.4);
 * `admission-deferred` is written but silent, so it is never a pending decision.
 */
export type StewardProjectEventKind =
  | 'permission-changed'
  | 'note'
  | 'launch-failed'
  | 'decision-pending'
  | 'evidence-passed'
  | 'budget-stop'
  | 'stalled'
  | 'router-error'
  | 'interrupted'
  | 'admission-deferred'
export type StewardProjectKind = 'git' | 'folder'
export type StewardPermissionLevel = 'restricted' | 'standard' | 'full'

/**
 * How a run's terminal ended, projected from its newest `pty-exit` finished/failed event. Only the
 * code and cause cross IPC; the raw payload (which also carries the pty id and incarnation) never
 * does. `null` means the ledger holds no such event.
 */
export type StewardRunExit = {
  code: number
  cause: TerminalExitCause
}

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
  endedAt: number | null
  exit: StewardRunExit | null
  /**
   * §3.1.1: whether a person has answered a decision this run was waiting on (the v7 `handledAt`
   * column, `!== null`). Answering does not change `state`: `needs-human` stays terminal.
   */
  handled: boolean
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
  /** §3.1.1: whether a person has answered this event (only `launch-failed` is answered). */
  handled: boolean
  /** Always present: every project-event kind is non-sensitive by construction. */
  payload: string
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
  | 'steward_event_not_found'

export type StewardError = {
  error: { code: StewardErrorCode }
}

export type StewardListRunsArgs = {
  projectId?: string
  onlyOpen?: boolean
  includeSensitive?: boolean
  limit?: number
  /**
   * §2.1: answer every run still waiting on a person (`state === 'needs-human' && !handled`), with no
   * `limit` applied. The pending set must never be truncated, because `needs-human` is terminal and
   * never deleted: a blocker that fell out of a display window would silently stop counting.
   */
  onlyPending?: boolean
}

export type StewardListProjectEventsArgs = {
  projectId: string
  limit?: number
  /** Same rule as `StewardListRunsArgs['onlyPending']`, for `launch-failed` project events. */
  onlyPending?: boolean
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

/**
 * Answer one decision (§3.1.1). Exactly one of the two ids must be given — the handler refuses both
 * or neither — and `handled: false` takes the answer back.
 */
export type StewardSetDecisionHandledArgs = {
  runId?: string
  projectEventId?: number
  handled: boolean
}

export type StewardListProjectsResult = { projects: StewardProjectView[] } | StewardError
export type StewardListRunsResult = { runs: StewardRunView[] } | StewardError
export type StewardGetRunResult = { run: StewardRunView; events: StewardEventView[] } | StewardError
export type StewardListProjectEventsResult = { events: StewardProjectEventView[] } | StewardError
export type StewardWriteResult = { ok: true } | StewardError

/**
 * The two "who is still owed an answer" rules, as the one implementation every reader shares:
 * the main-process `onlyPending` filters, the CLI's pending recomputation (§5) and the renderer's
 * badge and decisions list all call these, so none of them can drift from the others.
 *
 * Being *unanswered* is half of each rule: a run the ledger stopped for a person stays `needs-human`
 * after the answer (the marker is not a state change), so the view half must read both fields.
 */
export function isPendingRunState(state: StewardRunState): boolean {
  return state === 'needs-human'
}

/**
 * The kinds a person is owed an answer on: a launch that failed before it became a run, and the six
 * schema-v8 escalations. `admission-deferred` is deliberately absent — it is a queue position, not a
 * question, so it never reaches the badge or a card.
 */
const PENDING_PROJECT_EVENT_KINDS: ReadonlySet<StewardProjectEventKind> =
  new Set<StewardProjectEventKind>([
    'launch-failed',
    'decision-pending',
    'evidence-passed',
    'budget-stop',
    'stalled',
    'router-error',
    'interrupted'
  ])

export function isPendingProjectEventKind(kind: StewardProjectEventKind): boolean {
  return PENDING_PROJECT_EVENT_KINDS.has(kind)
}

export function isPendingRunView(run: Pick<StewardRunView, 'state' | 'handled'>): boolean {
  return isPendingRunState(run.state) && !run.handled
}

export function isPendingProjectEventView(
  event: Pick<StewardProjectEventView, 'kind' | 'handled'>
): boolean {
  return isPendingProjectEventKind(event.kind) && !event.handled
}

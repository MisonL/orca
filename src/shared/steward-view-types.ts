/**
 * The renderer-visible steward shapes, as they cross IPC. They live in `shared` so the main-process
 * handlers, the preload bridge and the view all read one contract — and so preload never imports
 * main-process code.
 *
 * The fields the view must hide by default (`agentCommand` / `agentArgs` / `agentEnv` /
 * `launchCommand` / run-event `payload`) are optional: the main process leaves them out unless the
 * caller explicitly opts in (design §8, D-M2-4). Project events are projected per kind: the M2
 * `note` / `permission-changed` / `launch-failed` payloads are non-sensitive by construction and
 * returned verbatim, while the six M3 card kinds — and any kind nobody anticipated — cross IPC as
 * `{"detail": …}` only, so a card's plan (its goal and acceptance criteria) never does.
 */
import type {
  DecisionInput,
  HumanAction,
  ProducedJson,
  RouterRule,
  RouterVerdictKind,
  StewardDecision,
  StewardRunOutcome
} from './steward-m3-types'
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
  /** M4: the watchdog stopped this run; the payload names which one (`silent` / `no-progress`). */
  | 'watchdog-terminated'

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
  /** M4: the progress watchdog's alert — commands keep failing; no state is written yet. */
  | 'progress-stalled'
  | 'router-error'
  | 'interrupted'
  | 'admission-deferred'
  /** M4 §9's audit line: a dead process's reservation was closed by the boot sweep. Never a card. */
  | 'budget-reservation-reclaimed'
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
  /**
   * The rejected run this attempt replaces (schema v8 `steward_runs.attemptOf`), or `null` — a
   * task's first attempt, and every row written before v8. A run id, never recorded text, so it
   * crosses IPC unconditionally (R11B-3).
   */
  attemptOf: string | null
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
  /**
   * Whether a person has answered this event. §3.1.1 wrote it for `launch-failed`; an M3 card is
   * answered too, through `answerPending` or a bare `acknowledge`, and a card answered this way is
   * the one a later failure must not land on.
   */
  handled: boolean
  /**
   * Whether the event names a run. A card without one is about the project or the task, and the
   * answers that need a run ("retry once") are not offered on it.
   */
  hasRun: boolean
  /**
   * Always present. M2's `note` / `permission-changed` / `launch-failed` payloads are non-sensitive
   * by construction and arrive verbatim; an M3 card arrives as `{"detail": …}` only — its plan
   * (goal and acceptance criteria) never crosses IPC (review 11A S3).
   */
  payload: string
}

/**
 * What `steward:changed` carries; `project` scope names the project whose events changed, and
 * `decision` says the router wrote a judgement (a card or a conclusion) rather than a run or a note.
 */
export type StewardChangeScope = 'run' | 'project' | 'decision' | 'all'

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
  /** M3: no router is running, so nothing can be judged — the message or answer was not recorded. */
  | 'steward_router_unavailable'
  /** M3: the router refused the answer (wrong card, already answered, a stop the host rejected). */
  | 'steward_action_refused'
  /**
   * M4 §5.4: the timer text is outside this build's dialect (a `COUNT`/`INTERVAL` key, an
   * unparseable cron). Refused at creation rather than read as something more frequent than written.
   */
  | 'steward_schedule_unreadable'
  /** M4 §5.4 / C-M4-3: no task text or no acceptance — a timer that would ask what "done" means. */
  | 'steward_schedule_no_acceptance'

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

/** M3: the router's judgements, masked unless opted in. `snapshotJson` never crosses this boundary. */
export type StewardListDecisionsArgs = {
  projectId?: string
  /** Which rows to keep: the newest `limit` (default and cap 50), oldest first as the ledger returns them. */
  limit?: number
  /** `true` prints recorded text verbatim; the default masks `message`, `verdict.reason` and `produced`. */
  includeSensitive?: boolean
}

/**
 * M3: a sentence a person typed for the steward. The id is made by the main process per call — one
 * send is one judgement, so sending the same words twice is two requests rather than a redelivery.
 */
export type StewardSubmitMessageArgs = {
  projectId: string
  text: string
}

/**
 * M3: a person's answer to one card (design §2.4). Every one of the seven actions goes through the
 * router; `targetId` is the card (`event:<id>`) and `feedback` is only read by `redo-output`.
 */
export type StewardHumanActionArgs = {
  action: HumanAction
  targetId: string
  decisionId?: number
  feedback?: string
}

export type StewardListProjectsResult = { projects: StewardProjectView[] } | StewardError
export type StewardListRunsResult = { runs: StewardRunView[] } | StewardError
export type StewardGetRunResult = { run: StewardRunView; events: StewardEventView[] } | StewardError
export type StewardListProjectEventsResult = { events: StewardProjectEventView[] } | StewardError
export type StewardWriteResult = { ok: true } | StewardError
export type {
  StewardCreateScheduleArgs,
  StewardCreateScheduleResult,
  StewardListSchedulesArgs,
  StewardListSchedulesResult,
  StewardScheduleView
} from './steward-schedule-view-types'

/**
 * 成果段 (M4 §10): what the steward produced, as the ledger recorded it. Its shape comes from the
 * view's pure projection (`steward-outcome-projection.ts`), restated here because the type crosses
 * IPC — a renderer that had to re-derive it would be a second implementation of the same rule.
 */
export type StewardOutcomeState =
  | 'accepted'
  | 'awaiting-review'
  | 'running'
  | 'retrying'
  | 'abandoned'

/** Every number here is a recorded fact: `command` events, or the change set the acceptance read. */
export type StewardOutcomeEvidence = {
  commands: number
  filesChanged: number
  insertions: number
  deletions: number
}

export type StewardOutcomeRow = {
  projectId: string
  taskId: string
  title: string
  state: StewardOutcomeState
  /** Which attempt this row describes: 1 for a task that never retried. */
  attempt: number
  evidence: StewardOutcomeEvidence
  /** The task's own `steward/<short>` branch (M4 §7); null for a non-git project or an unreadable checkout. */
  branch: string | null
  prUrl: string | null
}

export type StewardListOutcomeRowsResult = { rows: StewardOutcomeRow[] } | StewardError

/**
 * One router judgement as the view reads it (design §5): the facts a replay works from, with the
 * recorded text masked unless the caller opts in. `snapshotJson` is deliberately absent — it is the
 * canonical input `--verify` re-digests, and a display read has no use for it.
 *
 * Declared here so main, preload and the renderer share it, and so the masking rule
 * (`shared/steward-decision-view.ts`) and the screen cannot drift. The CLI's formatter aliases it.
 */
export type StewardDecisionView = {
  id: number
  at: number
  projectId: string
  taskId: string | null
  runId: string | null
  triggerId: string
  stage: StewardDecision['stage']
  rule: RouterRule
  verdict: { kind: RouterVerdictKind; reason: string }
  /**
   * Whether a person's veto sent this judgement to escalation (design §2.4). A fact, computed before
   * masking — the recorded `verdict.reason` is masked by default, so a prefix test on the view would
   * never see it.
   */
  vetoed: boolean
  /**
   * Whether the judgement handed something to a person (`produced.escalation` present). A fact, so the
   * log can say "handed to you" for an `accept` verdict whose escalation was a hand-off rather than an
   * acceptance — `escalateVetoedRetry` records exactly that (design §2.4).
   */
  escalated: boolean
  input: DecisionInput
  produced: ProducedJson | null
  ruleVersion: number
  snapshotDigest: string
}

export type StewardListDecisionsResult = { decisions: StewardDecisionView[] } | StewardError

/**
 * A task as the project ledger reads it (R11B-1). `summary` is the view's name for the task, derived
 * from `goal` — it is masked unless the caller opted in, like every other recorded text, and an
 * empty goal stays empty (there is nothing to hide). The acceptance text, its structured form and
 * the two reserved v8 fields never cross IPC: they are recorded prompt text or fields M3 does not
 * use, and a display read has no use for either.
 */
export type StewardTaskView = {
  id: string
  projectId: string
  /** The task row's own state. M3 derives a task's progress from its runs; this is not a completion. */
  state: StewardRunState
  createdAt: number
  /** How many attempts the task has spent (schema v8); a run count, never a retry counter. */
  attemptCount: number
  summary: string
}

export type StewardListTasksArgs = {
  projectId?: string
  /** `true` prints each task's goal verbatim; the default masks `summary`. */
  includeSensitive?: boolean
}

export type StewardListTasksResult = { tasks: StewardTaskView[] } | StewardError

/**
 * One run's business conclusion as the view reads it (R11B-2). Only the conclusion crosses:
 * `evidenceJson` is the acceptance text verbatim and stays in the ledger. A run with no row simply
 * does not appear, and the view reads that as "no conclusion yet".
 */
export type StewardRunOutcomeView = {
  runId: string
  outcome: StewardRunOutcomeKind
  decidedBy: string
  at: number
}

/** Mirrors `StewardRunOutcome['outcome']`; `accepted` is the only one that means "done" (§2.3). */
export type StewardRunOutcomeKind = StewardRunOutcome['outcome']

/** At most this many runs per outcome read: the ledger pane's window, with headroom for the pending set. */
export const OUTCOMES_READ_LIMIT = 200

export type StewardListOutcomesArgs = {
  runIds: string[]
}

export type StewardListOutcomesResult = { outcomes: StewardRunOutcomeView[] } | StewardError

/**
 * §2.3 / §6.5: `accepted` is the only conclusion that means done. One implementation for the main
 * process's ledger (`isTaskAccepted`) and the view's task row (R11B-6), so the two cannot drift.
 */
export function isAcceptedOutcome(outcome: StewardRunOutcomeKind | null | undefined): boolean {
  return outcome === 'accepted'
}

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
    'progress-stalled',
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

/** Runs and project events answer the same question through one entry point. */
export function isPendingDecision(
  subject:
    | Pick<StewardRunView, 'state' | 'handled'>
    | Pick<StewardProjectEventView, 'kind' | 'handled'>
): boolean {
  return 'state' in subject ? isPendingRunView(subject) : isPendingProjectEventView(subject)
}

/** Count for the entry-tab rule, the decisions empty state and Task 8's badge. */
export function countPending(
  runs: readonly Pick<StewardRunView, 'state' | 'handled'>[],
  projectEvents: Readonly<
    Record<string, readonly Pick<StewardProjectEventView, 'kind' | 'handled'>[]>
  >
): number {
  let count = 0
  for (const run of runs) {
    if (isPendingRunView(run)) {
      count += 1
    }
  }
  for (const events of Object.values(projectEvents)) {
    for (const event of events) {
      if (isPendingProjectEventView(event)) {
        count += 1
      }
    }
  }
  return count
}

/**
 * Daemon shape (M4 §6.2/§6.4): the desktop's read of orcad through its paired connection. A failed
 * call is `reachable: false` — the view says 「管家实例不可达」 — never an empty list that looks like
 * "the steward produced nothing".
 */
export type StewardRemoteReadResult =
  | { reachable: true; result: Record<string, unknown> }
  | { reachable: false; reason: 'unreachable' }

/**
 * The forwarded card answer. `delivered: false` means the call never reached orcad; the click is
 * recorded locally as `answer-undelivered` and the person is told to retry (C-M4-6 item 4).
 */
export type StewardRemoteAnswerResult =
  | { ok: true }
  | { ok: false; code: string; delivered: boolean }

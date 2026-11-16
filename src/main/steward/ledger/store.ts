import { join } from 'node:path'
import { getAppEnvironment } from '../../../shared/app-environment'
import type SyncDatabase from '../../sqlite/sync-database'
import { openLedgerDatabase } from './open-ledger'
import { IN_FLIGHT_RUN_STATES_SQL } from './run-states'
import { SerializedRouterDecisionWriter } from './store-router-decisions'
import type { FinishRunResult, WatchdogSettleInput } from './store-run-writes'
import type { BeginAttemptRunInput, TakeoverLaunchFacts } from './store-router-dispatch'
import type { AnswerPendingInput, SettleDecisionInput } from './store-router-decisions'
import {
  EVENT_COLUMNS,
  RUN_SELECT_COLUMNS,
  RUN_SUMMARY_SELECT_SQL,
  requireRow,
  toStewardEvent,
  toStewardProject,
  toStewardRun,
  toStewardRunSummary,
  toStewardTask
} from './rows'
import type { ProjectEventInsert, TaskCreateInput } from './store-inputs'
import type {
  RouterRule,
  StewardDecision,
  StewardRunOutcome
} from '../../../shared/steward-m3-types'
import type {
  RunState,
  StewardEvent,
  StewardProject,
  StewardProjectEvent,
  StewardRun,
  StewardRunSummary,
  StewardTask
} from './types'

export { STEWARD_LEDGER_CLOSED, STEWARD_LEDGER_UNREADABLE } from './errors'

/** `startRun` input. `agentCommand`/`agentArgs`/`agentEnv`/`ptyId`/`worktreeId` are optional so a caller that does not yet have a recipe or a PTY still records a run; the schema defaults then apply. */
export type StartRunInput = Omit<
  StewardRun,
  | 'id'
  | 'state'
  | 'startedAt'
  | 'endedAt'
  | 'agentCommand'
  | 'agentArgs'
  | 'agentEnv'
  | 'ptyId'
  | 'worktreeId'
  | 'attemptOf'
  | 'baseSha'
> & {
  id?: string
  agentCommand?: string
  agentArgs?: string
  agentEnv?: Record<string, string>
  /** The daemon session holding this run; omitted or empty means unknown. */
  ptyId?: string
  /** The workspace this run belongs to; omitted or empty means unknown. */
  worktreeId?: string
  /**
   * The state the run is recorded in before anything was started. `running` is the historical
   * default (a run recorded from an already-live session); a dispatch that must be visible before
   * spawn passes `launching`, which is also what the takeover branch looks for.
   */
  state?: 'launching' | 'running'
  /** The rejected run this attempt replaces; omitted means this is the task's first attempt. */
  attemptOf?: string | null
  /** `git rev-parse HEAD` at dispatch; omitted means no base was recorded. */
  baseSha?: string | null
}

export type LedgerStore = {
  close(): void
  getSchemaVersion(): number
  listOpenRuns(): StewardRun[]
  /**
   * Every run the ledger holds, most recently touched first, terminal states included. `onlyOpen`
   * narrows the list to the states recovery can still act on, which is what `listOpenRuns` returns.
   */
  listRuns(options?: ListRunsOptions): StewardRunSummary[]
  /** One run with the project its task belongs to; null when the ledger has no such run. */
  getRun(id: string): StewardRunSummary | null
  /** A run's events, oldest first. `limit` keeps only the most recent ones (still oldest first). */
  listEvents(runId: string, limit?: number): StewardEvent[]
  /**
   * Whether a run ever recorded an event of this kind. Asked on a timer, so it exists separately
   * from `listEvents`: the caller needs one bit, not every payload the run ever wrote.
   */
  hasRunEvent(runId: string, kind: StewardEvent['kind']): boolean
  /** Every project, oldest first: what the view groups runs under. */
  listProjects(): StewardProject[]
  /**
   * A project's own events (permission changes, notes, launch failures), oldest first. `limit` keeps
   * only the most recent ones, still oldest first — the same convention `listEvents` follows.
   */
  listProjectEvents(projectId: string, limit?: number): StewardProjectEvent[]
  /** One project-level event by id, or null when there is none: a read, so a caller can answer "no such event". */
  getProjectEvent(eventId: number): StewardProjectEvent | null
  /**
   * Record one project-level event with a caller-serialized payload. This is the write point a launch
   * that failed before it became a run uses, so its payload shape stays the caller's.
   */
  appendProjectEvent(
    projectId: string,
    kind: StewardProjectEvent['kind'],
    payload: string,
    at?: number
  ): void
  /**
   * Change a project's permission level and record the change as one event in the same transaction.
   * Idempotent: the level already stored leaves both the row and the event log untouched.
   */
  setProjectPermission(
    projectId: string,
    level: StewardProject['permissionLevel'],
    now?: number
  ): void
  /** Leave a note for a project as one `note` event carrying the text. */
  addProjectNote(projectId: string, text: string, now?: number): void
  upsertProject(input: Omit<StewardProject, 'createdAt'>): StewardProject
  /** One project by id, or null when there is none: a read, so recovery can ask without writing. */
  getProject(id: string): StewardProject | null
  /** Record a task; `attemptCount` starts at 0 and the reserved v8 fields stay at their defaults. */
  createTask(input: TaskCreateInput): StewardTask
  /** The project's task with this exact goal, so a caller can find the one it created instead of creating another. */
  findTaskByGoal(projectId: string, goal: string): StewardTask | null
  /** Whether a global pause is in effect for the day `midnight` starts (v9, design §8.2). */
  /** When a global pause ends, or null when none is set (the queue's retry time after a pause). */
  globalPauseUntil(): number | null
  isGloballyPaused(midnight: number): boolean
  /** Whether the project's own pause has not yet expired (v9, design §8.2). */
  isProjectAutoPaused(projectId: string, now: number): boolean
  /** Whether another task already holds this external object (v9, design §5.1). */
  hasOriginClaim(projectId: string, originKey: string): boolean
  /** Set or clear the global pause (`steward.control`, M4 §8.2). `null` clears. */
  setGlobalPauseUntil(until: number | null, now: number): void
  /** Set or clear a project's own pause; the snapshot rule reads these two columns back. */
  setProjectAutoPauseUntil(projectId: string, until: number | null, reason: string | null): void

  /** Every task, oldest first: the snapshot the router judges from reads them all. */
  listTasks(): StewardTask[]
  startRun(input: StartRunInput): { run: StewardRun; created: boolean }
  bindProviderSession(runId: string, providerSessionId: string): void
  /**
   * Move an open run into one of the two still-in-flight states. Terminal states are refused:
   * `needs-human` must never be resurrected, and a finished run that runs again is a new run.
   * `attemptId`, when given, is recorded in the state-change event so a recovery attempt can be
   * traced back to it.
   */
  setRunState(id: string, state: 'launching' | 'recovering', attemptId?: string): void
  /**
   * Take ownership of a run for one recovery attempt: a single conditional update that only lands
   * while the run is `launching` or `running`. `true` means this attempt owns it; `false` means it is
   * already being recovered, terminal, or gone. The claim is written as one `recovery` event
   * carrying `attemptId`, which is the ownership record — no extra column.
   */
  claimRun(id: string, attemptId: string): boolean
  /**
   * Record that a recovery brought the run back: a live session holds it again, so the run is
   * `running` again and its end is unset. `ptyId` is the session the recovery started, written
   * verbatim — an empty one means "could not name it", never "keep the previous one", because the
   * previous id names a process that is gone. The state change and its `recovery` event share one
   * transaction, and `attemptId` ties it to the attempt.
   */
  reattachRun(id: string, ptyId: string, attemptId?: string, facts?: Record<string, unknown>): void
  finishRun(
    id: string,
    state: Exclude<RunState, 'launching' | 'running' | 'recovering'>,
    endedAt?: number,
    event?: Omit<StewardEvent, 'id' | 'runId'>
  ): FinishRunResult
  /** Settle a run the watchdog stopped (C-M4-22): state, its event and its card, in one transaction. */
  terminateRunForWatchdog(input: WatchdogSettleInput & { settle: 'failed' | 'needs-human' }): {
    result: FinishRunResult
    cardId: number | null
  }
  /** Record a watchdog kill without settling the run: the exit that follows settles it `failed`. */
  recordWatchdogTermination(input: Omit<WatchdogSettleInput, 'card'>): void
  appendEvent(input: Omit<StewardEvent, 'id'>): void
  /**
   * Record that a person answered a blocked run, or took that answer back. Idempotent, and the run's
   * state is untouched: `needs-human` is terminal, so an acknowledgement is never a revival. A
   * `human-action` event marks the change.
   */
  setRunHandled(runId: string, handled: boolean, now?: number): void
  /** The same marker for one project-level event. Idempotent, and it writes no event of its own. */
  setProjectEventHandled(eventId: number, handled: boolean, now?: number): void

  // ---- M3: the router's decisions, overrides, outcomes and dispatch writers (design §3) ----
  //
  // The spec's `escalateOnce({projectEvent, runId, event})` is `rejectOnce`: "reject this dispatch"
  // writes the `steward_router_overrides` row *and* records the answer (its `human-action` event and
  // the card's handled marker) in one transaction, so a crash cannot leave a veto whose card still
  // asks (design §2.4).
  /**
   * "Reject this dispatch": the veto and the answer that asked for it, in one commit. Returns the
   * override's id.
   */
  rejectOnce(input: {
    projectId: string
    rule: RouterRule
    taskId: string | null
    eventId: number
  }): number
  /**
   * Claim a trigger as a `pending` decision, one row per `triggerId`. A repeat answers with the row
   * the first call wrote: `claimed: false` plus the stage it is in, so nothing dispatches twice.
   */
  claimTrigger(input: {
    projectId: string
    taskId: string | null
    runId: string | null
    triggerId: string
    inputJson: string
  }): { claimed: boolean; id: number; stage: 'pending' | 'applied' }
  /** Settle a claimed decision with its real rule, verdict, produced record and snapshot. */
  settleDecision(id: number, input: SettleDecisionInput): void
  /**
   * Delete a `pending` claim the judgement found nothing to do in (`true`), so a redelivery judges
   * again and an idle tick leaves no row. An `applied` decision is never deleted (`false`).
   */
  releaseClaim(decisionId: number): boolean
  /** One decision by id, or null when the ledger has none. */
  getDecision(id: number): StewardDecision | null
  /** Decisions oldest first, optionally for one project or one task; `limit` keeps the newest. */
  listDecisions(opts?: { projectId?: string; taskId?: string; limit?: number }): StewardDecision[]
  /** A run's business outcome, or null when nothing has concluded about it yet. */
  getOutcome(runId: string): StewardRunOutcome | null
  /** Whether any of the task's runs is `accepted` — the only meaning of "done". */
  isTaskAccepted(taskId: string): boolean
  /** One commit: the run's outcome and the decision that produced it. Forward-only. */
  settleAcceptance(input: {
    decisionId: number
    outcome: StewardRunOutcome
    evidenceJson?: string
  }): void
  /**
   * One commit: the run's outcome (when there is one) and the decision's full conclusion. The router
   * writes conclusions through this, so a decision is never `applied` with a placeholder instead of
   * what was judged.
   */
  settleConclusion(input: {
    decisionId: number
    outcome?: StewardRunOutcome
    decision: SettleDecisionInput
  }): void
  /** One commit: the task (created on its first attempt, counted on every one) and a `launching` run. */
  beginAttemptRun(input: BeginAttemptRunInput): { runId: string }
  /** Write a project event at most once per `(projectId, dedupeKey)`; `true` when it wrote a new row. */
  appendProjectEventOnce(input: Omit<ProjectEventInsert, 'at'> & { at?: number }): boolean
  /** Veto one rule for one task (or the whole project with `taskId: null`); returns the override id. */
  appendOverride(input: { projectId: string; rule: RouterRule; taskId: string | null }): number
  /** A project's overrides, oldest first. */
  listOverrides(projectId: string): { id: number; rule: RouterRule; taskId: string | null }[]
  /** Take a veto back; an id the ledger does not hold is a no-op. */
  removeOverride(id: number): void
  /** Attach a dispatch's pty and move the run to `running` in one conditional update; `false` = missed. */
  attachLaunchPty(runId: string, ptyId: string): boolean
  /** The launch claiming the run a dispatch recorded, with what actually started; `false` = missed. */
  takeoverLaunch(runId: string, facts: TakeoverLaunchFacts): boolean
  /**
   * How many runs started at or after `since`, optionally only one project's: the budget's fact
   * source. A run that never got a terminal (`ptyId` empty) does not count — nothing ran, so it spent
   * nothing. That is exactly the run an admission deferral leaves behind, which would otherwise make
   * a host at its cap look like a spent budget after a handful of queued ticks.
   */
  countRunsSince(since: number, projectId?: string): number
  /**
   * Undo an attempt a dispatch booked and never spent (the host deferred before anything spawned):
   * the run ends `failed` and the task's `attemptCount` goes back, in one commit. `false` when the
   * run has a terminal already — a real process fact is not undone here.
   */
  rollbackUnstartedAttempt(runId: string, detail?: Record<string, unknown>): boolean
  /** The run a session holds; an empty pty id names no session and never matches. */
  findRunByPtyId(ptyId: string): StewardRun | null
  /** The run a decision produced: the one whose `started` event names it, or null. */
  findRunByDecisionId(decisionId: number): StewardRun | null
  /**
   * A dispatch decision's run: the decision carries a `dispatch` record and the run's `started`
   * event names the decision. The one indexed answer to "did the router start this run", which the
   * boot sweep asks of every ended run; a run started by hand has no such pair.
   */
  findRouterDispatchRun(runId: string): StewardRun | null
  /** One commit: a person's `human-action` event, the card's handled marker, the decision and the outcome. */
  answerPending(input: AnswerPendingInput): void
  /** Move a task into a state. Tests and M4 only: M3 derives a task's state from its runs. */
  setTaskState(taskId: string, state: RunState): void
}

/**
 * The read half of the ledger API. A read-only consumer (the CLI) is handed exactly this, so it
 * cannot write even by accident. `listProjects`/`listProjectEvents` are here because §5 of the M2
 * design promises the view's numbers can be recomputed from the CLI, and a pending decision can be a
 * project-level `launch-failed` event (§3.1.1). `listDecisions`/`getDecision` are the M3 replay
 * surface (§5): the CLI recomputes a decision's digest and prints its snapshot, and never writes.
 */
export type LedgerReader = Pick<
  LedgerStore,
  | 'close'
  | 'getSchemaVersion'
  | 'listOpenRuns'
  | 'listRuns'
  | 'getRun'
  | 'listEvents'
  | 'findRouterDispatchRun'
  | 'listProjects'
  | 'listProjectEvents'
  | 'listDecisions'
  | 'getDecision'
  | 'listTasks'
>

export const LEDGER_FILE_NAME = 'steward-ledger.db'

/** How `listRuns` narrows its answer. */
export type ListRunsOptions = {
  /** Keep only runs recovery can still act on (`launching`/`running`/`recovering`). */
  onlyOpen?: boolean
  /** Cap the number of rows; the most recently touched runs are kept. */
  limit?: number
}

/** Ledger location inside the Orca user data directory; `baseDir` exists so tests (and headless hosts) can point at a temporary directory. */
export function defaultLedgerPath(baseDir?: string): string {
  return join(baseDir ?? getAppEnvironment().getPath('userData'), LEDGER_FILE_NAME)
}

export function openLedger(dbPath: string): LedgerStore {
  return new SqliteLedgerStore(openLedgerDatabase(dbPath))
}

/**
 * Wrap a connection the caller already opened. Read-only consumers (the CLI) use this so opening a
 * ledger for inspection never creates it, migrates it, or re-permissions it.
 */
export function ledgerStoreOn(db: SyncDatabase): LedgerStore {
  return new SqliteLedgerStore(db)
}

class SqliteLedgerStore extends SerializedRouterDecisionWriter implements LedgerStore {
  getSchemaVersion(): number {
    this.assertOpen()
    const row = this.db.prepare('PRAGMA user_version').get()
    return Number(row?.user_version ?? 0)
  }

  listOpenRuns(): StewardRun[] {
    this.assertOpen()
    // Only in-flight runs may be recovered: launching/recovering are pre-terminal, while
    // needs-human and archived are terminal and re-listing them would send the same session back
    // into the recovery queue on every boot. Same literal `listRuns` uses, from one constant.
    const rows = this.db
      .prepare(
        `SELECT ${RUN_SELECT_COLUMNS}
           FROM steward_runs
          WHERE state IN ${IN_FLIGHT_RUN_STATES_SQL}
          ORDER BY startedAt ASC, id ASC`
      )
      .all()
    return rows.map(toStewardRun)
  }

  listRuns(options: ListRunsOptions = {}): StewardRunSummary[] {
    this.assertOpen()
    // Ordered by what the ledger last recorded, not by when the run started: a run that is being
    // recovered right now must not sort below one that merely started later.
    const where = options.onlyOpen ? ` WHERE r.state IN ${IN_FLIGHT_RUN_STATES_SQL}` : ''
    const limit = options.limit === undefined ? '' : ' LIMIT ?'
    const statement = this.db.prepare(
      `${RUN_SUMMARY_SELECT_SQL}${where} ORDER BY updatedAt DESC, r.id ASC${limit}`
    )
    const rows = options.limit === undefined ? statement.all() : statement.all(options.limit)
    return rows.map(toStewardRunSummary)
  }

  getRun(id: string): StewardRunSummary | null {
    this.assertOpen()
    const row = this.db.prepare(`${RUN_SUMMARY_SELECT_SQL} WHERE r.id = ?`).get(id)
    // A missing run is a fact, not a failure: only a caller that expected one treats it as an error.
    return row ? toStewardRunSummary(row) : null
  }

  listEvents(runId: string, limit?: number): StewardEvent[] {
    this.assertOpen()
    const limitClause = limit === undefined ? '' : ' LIMIT ?'
    const statement = this.db.prepare(
      `SELECT ${EVENT_COLUMNS} FROM steward_events WHERE runId = ? ORDER BY at DESC, id DESC${limitClause}`
    )
    // Read newest-first to make LIMIT mean "the most recent ones", then hand back ledger order.
    const rows = limit === undefined ? statement.all(runId) : statement.all(runId, limit)
    return rows.map(toStewardEvent).toReversed()
  }

  hasRunEvent(runId: string, kind: StewardEvent['kind']): boolean {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT 1 AS present FROM steward_events WHERE runId = ? AND kind = ? LIMIT 1')
      .get(runId, kind)
    return row !== undefined
  }

  upsertProject(input: Omit<StewardProject, 'createdAt'>): StewardProject {
    return this.runSerializedWrite(() => {
      this.db
        .prepare(
          `INSERT INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             worktreeId = excluded.worktreeId,
             kind = excluded.kind`
        )
        .run(input.id, input.worktreeId, input.kind, input.permissionLevel, Date.now())
      const row = this.db
        .prepare(
          'SELECT id, worktreeId, kind, permissionLevel, createdAt FROM steward_projects WHERE id = ?'
        )
        .get(input.id)
      return toStewardProject(requireRow(row, `project ${input.id}`))
    })
  }

  getProject(id: string): StewardProject | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        'SELECT id, worktreeId, kind, permissionLevel, createdAt FROM steward_projects WHERE id = ?'
      )
      .get(id)
    // A missing project is a fact, not a failure: recovery reads it as "no level recorded".
    return row ? toStewardProject(row) : null
  }

  createTask(input: TaskCreateInput): StewardTask {
    return this.runSerializedWrite(() => this.insertTask(input))
  }

  findTaskByGoal(projectId: string, goal: string): StewardTask | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT id, projectId, goal, acceptance, state, createdAt, attemptCount, acceptanceJson,
                parentTaskId, handledAt
           FROM steward_tasks
          WHERE projectId = ? AND goal = ?
          ORDER BY createdAt ASC, id ASC
          LIMIT 1`
      )
      .get(projectId, goal)
    if (!row) {
      return null
    }
    return toStewardTask(row)
  }

  /** Every task, oldest first: what `beginAttemptRun` counts against and the router reads whole. */
  listTasks(): StewardTask[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        `SELECT id, projectId, goal, acceptance, state, createdAt, attemptCount, acceptanceJson,
                parentTaskId, handledAt
           FROM steward_tasks
          ORDER BY createdAt ASC, id ASC`
      )
      .all()
    return rows.map(toStewardTask)
  }

  appendEvent(input: Omit<StewardEvent, 'id'>): void {
    this.runSerializedWrite(() => this.insertEvent(input))
  }
}

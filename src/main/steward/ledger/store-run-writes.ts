import { randomUUID } from 'node:crypto'
import { IN_FLIGHT_RUN_STATES, IN_FLIGHT_RUN_STATES_SQL, TERMINAL_RUN_STATES } from './run-states'
import { RUN_COLUMNS, RUN_SELECT_COLUMNS, requireRow, toStewardRun, toRunState } from './rows'
import { nextUpdatedAt } from './ledger-cursor'
import { SerializedControlStateWriter } from './store-control-state'
import type { StartRunInput } from './store'
import type { ProjectEventInsert, TaskCreateInput } from './store-inputs'
import type { RunState, StewardEvent, StewardRun, StewardTask } from './types'

/** What `terminateRunForWatchdog` is told: the run, when, why, and the card that explains the kill. */
export type WatchdogSettleInput = {
  run: Pick<StewardRun, 'id'> & { projectId: string }
  at: number
  reason: string
  detail: string
  card?: Omit<ProjectEventInsert, 'projectId' | 'runId' | 'at'>
}

/** What `finishRun` did: the terminal write this call made, or the one it found already there. */
export type FinishRunResult = { settled: true } | { settled: false; reason: 'already-settled' }

/**
 * Every write that changes a run row. Split out of `store.ts` so the ledger API file stays readable:
 * what lives here is how a run moves through its states, never how the ledger is opened or what a
 * project and task are. The API class inherits these and exposes them through `LedgerStore`.
 */
export abstract class SerializedRunWriter extends SerializedControlStateWriter {
  startRun(input: StartRunInput): { run: StewardRun; created: boolean } {
    return this.runSerializedWrite(() => {
      // Only a run with a provider session has an identity to dedupe on. A fresh launch does not
      // know its session yet, so two launches are genuinely two runs and must both be recorded.
      // On a dedupe hit the stored run wins and a caller-supplied `input.id` is intentionally
      // ignored: callers must use the returned `run.id` rather than assume theirs was persisted.
      // A run that is mid-recovery still owns its session: restoring it as a second live run would
      // put two processes on one session.
      if (input.providerSessionId !== null) {
        const existing = this.db
          .prepare(
            `SELECT ${RUN_SELECT_COLUMNS}
               FROM steward_runs
              WHERE taskId = ? AND providerSessionId IS ? AND environmentId = ?
                AND state IN ${IN_FLIGHT_RUN_STATES_SQL}
              ORDER BY startedAt ASC, id ASC
              LIMIT 1`
          )
          .get(input.taskId, input.providerSessionId, input.environmentId)
        if (existing) {
          return { run: toStewardRun(existing), created: false }
        }
      }

      const run: StewardRun = {
        id: input.id ?? randomUUID(),
        taskId: input.taskId,
        agent: input.agent,
        providerSessionId: input.providerSessionId,
        launchCommand: input.launchCommand,
        agentCommand: input.agentCommand ?? '',
        agentArgs: input.agentArgs ?? '',
        agentEnv: input.agentEnv ?? {},
        cwd: input.cwd,
        environmentId: input.environmentId,
        worktreeId: input.worktreeId ?? '',
        ptyId: input.ptyId ?? '',
        // A dispatch records the run before it spawns (`launching`); everything else is live already.
        state: input.state ?? 'running',
        startedAt: Date.now(),
        endedAt: null,
        attemptOf: input.attemptOf ?? null,
        baseSha: input.baseSha ?? null
      }
      // The 15 `RUN_COLUMNS` placeholders stay as they were; the v8 columns each add their own `?`.
      this.db
        .prepare(
          `INSERT INTO steward_runs (${RUN_COLUMNS}, attemptOf, baseSha) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          run.id,
          run.taskId,
          run.agent,
          run.agentCommand,
          run.providerSessionId,
          run.launchCommand,
          run.cwd,
          run.environmentId,
          run.agentArgs,
          JSON.stringify(run.agentEnv),
          run.state,
          run.startedAt,
          run.endedAt,
          run.ptyId,
          run.worktreeId,
          run.attemptOf,
          run.baseSha
        )
      return { run, created: true }
    })
  }

  bindProviderSession(runId: string, providerSessionId: string): void {
    this.runSerializedWrite(() => {
      const current = requireRow(
        this.db
          .prepare('SELECT taskId, environmentId, state FROM steward_runs WHERE id = ?')
          .get(runId),
        `run ${runId}`
      )
      // The session id is always recorded; only the dedupe below is limited to in-flight runs.
      this.db
        .prepare('UPDATE steward_runs SET providerSessionId = ? WHERE id = ?')
        .run(providerSessionId, runId)
      if (!IN_FLIGHT_RUN_STATES.has(toRunState(current.state))) {
        return
      }
      // Two launches (both started sessionless) can resolve to the same provider session. The run
      // that already owns it wins; this one is archived, never deleted, so the history stays whole.
      // A recovering run counts as an owner: it is being brought back onto that very session.
      const owner = this.db
        .prepare(
          `SELECT id FROM steward_runs
            WHERE taskId = ? AND providerSessionId IS ? AND environmentId = ?
              AND state IN ${IN_FLIGHT_RUN_STATES_SQL} AND id <> ?
            ORDER BY startedAt ASC, id ASC
            LIMIT 1`
        )
        .get(String(current.taskId), providerSessionId, String(current.environmentId), runId)
      if (!owner) {
        return
      }
      const endedAt = Date.now()
      this.db
        .prepare("UPDATE steward_runs SET state = 'archived', endedAt = ? WHERE id = ?")
        .run(endedAt, runId)
      this.insertEvent({
        runId,
        kind: 'archived',
        payload: JSON.stringify({
          reason: 'provider-session-owned-by-another-run',
          providerSessionId,
          keptRunId: String(owner.id)
        }),
        at: endedAt
      })
    })
  }

  setRunState(id: string, state: 'launching' | 'recovering', attemptId?: string): void {
    this.runSerializedWrite(() => {
      const current = requireRow(
        this.db.prepare('SELECT state FROM steward_runs WHERE id = ?').get(id),
        `run ${id}`
      )
      const from = toRunState(current.state)
      if (TERMINAL_RUN_STATES.has(from)) {
        // Reviving a needs-human run would put a human-blocked session back on the auto-recovery
        // queue; reviving a finished one would overwrite the record of how it ended.
        throw new Error(`steward ledger run ${id} is ${from} and cannot become ${state}`)
      }
      // endedAt stays untouched: every state reachable here is still in flight.
      this.db.prepare('UPDATE steward_runs SET state = ? WHERE id = ?').run(state, id)
      this.insertEvent({
        runId: id,
        kind: 'recovery',
        payload: JSON.stringify({
          reason: 'state-change',
          state,
          from,
          ...(attemptId === undefined ? {} : { attemptId })
        }),
        at: Date.now()
      })
    })
  }

  claimRun(id: string, attemptId: string): boolean {
    return this.runSerializedWrite(() => {
      // One statement decides ownership: the WHERE clause makes a second, concurrent attempt either
      // miss the row entirely (update already committed) or find it terminal. No read-then-write gap.
      // A run already in `recovering` belongs to whichever claim put it there, so a fresh claim only
      // takes `launching`/`running`; otherwise two live processes could share one run.
      const { changes } = this.db
        .prepare(
          "UPDATE steward_runs SET state = 'recovering' WHERE id = ? AND state IN ('launching', 'running')"
        )
        .run(id)
      if (Number(changes) === 0) {
        return false
      }
      this.insertEvent({
        runId: id,
        kind: 'recovery',
        payload: JSON.stringify({ reason: 'recovery-claimed', attemptId }),
        at: Date.now()
      })
      return true
    })
  }

  reattachRun(
    id: string,
    ptyId: string,
    attemptId?: string,
    facts?: Record<string, unknown>
  ): void {
    this.runSerializedWrite(() => {
      requireRow(this.db.prepare('SELECT id FROM steward_runs WHERE id = ?').get(id), `run ${id}`)
      // An unnamed session is written as empty, not carried over from the previous one: the old id
      // names a process that is gone, and keeping it would make the next boot believe it is alive.
      // Empty reads as "no evidence", which is exactly what this recovery produced.
      this.db
        .prepare(
          "UPDATE steward_runs SET state = 'running', pty_id = ?, endedAt = NULL WHERE id = ?"
        )
        .run(ptyId, id)
      this.insertEvent({
        runId: id,
        kind: 'recovery',
        payload: JSON.stringify({
          reason: 'recovered',
          ptyId,
          ...(attemptId === undefined ? {} : { attemptId }),
          ...facts
        }),
        at: Date.now()
      })
    })
  }

  /**
   * Move an in-flight run to a terminal state — once (M4 C-M4-22). The UPDATE is a compare-and-swap
   * on the two in-flight states, so two settlers racing the same run (the exit observer and the
   * watchdog are the two that do) cannot both write a terminal state: the loser learns it lost and
   * writes only the event it still owes, never a second state.
   */
  finishRun(
    id: string,
    state: Exclude<RunState, 'launching' | 'running' | 'recovering'>,
    endedAt?: number,
    event?: Omit<StewardEvent, 'id' | 'runId'>
  ): FinishRunResult {
    return this.runSerializedWrite(() =>
      this.settleRunOnce(id, state, endedAt ?? Date.now(), event)
    )
  }

  /**
   * The one terminal write, for callers that already hold the transaction. The UPDATE is a
   * compare-and-swap on the in-flight states, so two settlers racing the same run (the exit observer
   * and the watchdog are the two that do) cannot both write a terminal state: the loser learns it
   * lost and writes only the event it still owes, never a second state.
   */
  protected settleRunOnce(
    id: string,
    state: Exclude<RunState, 'launching' | 'running' | 'recovering'>,
    at: number,
    event?: Omit<StewardEvent, 'id' | 'runId'>
  ): FinishRunResult {
    // C-M4-22, the rule the design writes in full: "once the watchdog has written its termination,
    // the exit observer settles the run `failed`". That only holds if the termination is in the table
    // *before* anyone decides the state — the watchdog writes it first and kills afterwards, so an
    // exit that arrives mid-kill already sees it, and this read is what makes the outcome independent
    // of which of the two arrived first. Same transaction as the UPDATE, so no reader sees a state
    // that contradicts the events beside it.
    const settledAs = this.watchdogTerminated(id) ? 'failed' : state
    const { changes } = this.db
      .prepare(
        `UPDATE steward_runs SET state = ?, endedAt = ?, updatedAt = ?
          WHERE id = ? AND state IN ${IN_FLIGHT_RUN_STATES_SQL}`
      )
      .run(settledAs, at, nextUpdatedAt(this.db), id)
    if (Number(changes) === 0) {
      // No row at all is a caller bug; a row already terminal is a race the CAS just decided.
      const row = this.db.prepare('SELECT state FROM steward_runs WHERE id = ?').get(id)
      if (row === undefined) {
        throw new Error(`steward ledger has no run ${id}`)
      }
      // The event records what happened to the process, which is true whether or not this caller was
      // the one who closed the run — so it is written either way.
      if (event) {
        this.insertEvent({ ...event, runId: id })
      }
      return { settled: false, reason: 'already-settled' }
    }
    if (event) {
      this.insertEvent({ ...event, runId: id })
    }
    return { settled: true }
  }

  /** Whether a watchdog recorded that it — not the agent — ended this run. */
  protected watchdogTerminated(runId: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM steward_events WHERE runId = ? AND kind = 'watchdog-terminated' LIMIT 1"
        )
        .get(runId) !== undefined
    )
  }

  protected insertEvent(input: Omit<StewardEvent, 'id'>): void {
    this.db
      .prepare('INSERT INTO steward_events (runId, kind, payload, at) VALUES (?, ?, ?, ?)')
      .run(input.runId, input.kind, input.payload, input.at)
  }

  /**
   * The one task INSERT. `createTask` and `beginAttemptRun` both come through here, so the two
   * cannot drift on which v8 fields a new task gets.
   */
  protected insertTask(input: TaskCreateInput): StewardTask {
    const task: StewardTask = {
      id: input.id,
      projectId: input.projectId,
      goal: input.goal,
      acceptance: input.acceptance,
      // v1 task state only records "active". Terminal state is derived by aggregating the
      // task's runs, so a freshly created task starts as running and never stores finished.
      state: 'running',
      createdAt: Date.now(),
      attemptCount: input.attemptCount ?? 0,
      acceptanceJson: input.acceptanceJson ?? null,
      parentTaskId: input.parentTaskId ?? null,
      handledAt: input.handledAt ?? null
    }
    this.db
      .prepare(
        `INSERT INTO steward_tasks
           (id, projectId, goal, acceptance, state, createdAt, attemptCount, acceptanceJson,
            parentTaskId, handledAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.id,
        task.projectId,
        task.goal,
        task.acceptance,
        task.state,
        task.createdAt,
        task.attemptCount,
        task.acceptanceJson,
        task.parentTaskId,
        task.handledAt
      )
    return task
  }
}

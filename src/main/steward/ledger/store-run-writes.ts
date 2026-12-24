import { randomUUID } from 'node:crypto'
import { IN_FLIGHT_RUN_STATES, IN_FLIGHT_RUN_STATES_SQL, TERMINAL_RUN_STATES } from './run-states'
import { RUN_COLUMNS, RUN_SELECT_COLUMNS, requireRow, toStewardRun, toRunState } from './rows'
import { nextUpdatedAt } from './ledger-cursor'
import { SerializedTaskWriter } from './store-task-writes'
import type { StartRunInput } from './store'
import type { ProjectEventInsert } from './store-inputs'
import type { RunState, StewardEvent, StewardRun } from './types'

/** What `terminateRunForWatchdog` is told: the run, when, why, and the card explaining the kill. */
export type WatchdogSettleInput = {
  run: Pick<StewardRun, 'id'> & { projectId: string }
  at: number
  reason: string
  detail: string
  card?: Omit<ProjectEventInsert, 'projectId' | 'runId' | 'at'>
  /**
   * Structured facts the caller read off the ledger at the moment of the stop (e.g. a look's
   * `noCommandsAtStop`). Merged into the `watchdog-terminated` payload beside `reason` and `detail`:
   * the sentence is for a person, the fields are for anything that must name the fact, not guess it
   * from wording — and on this host the record is the only row a stop leaves behind.
   *
   * Not only the caller's: the settlement also merges the stop's own evidence (what the host answered —
   * `ptyKilled`, and the verdict or sentence it gave) into this same payload, so a proven kill and an
   * unproven one are told apart by fields rather than by wording (M5 §4.9, D-M5-12).
   */
  facts?: Readonly<Record<string, unknown>>
}

/** What `finishRun` did: the terminal write this call made, or the one it found already there. */
export type FinishRunResult = { settled: true } | { settled: false; reason: 'already-settled' }

/**
 * Every write that changes a run row. Split out of `store.ts` so the ledger API file stays readable:
 * what lives here is how a run moves through its states, never how the ledger is opened or what a
 * project and task are. The API class inherits these and exposes them through `LedgerStore`.
 */
export abstract class SerializedRunWriter extends SerializedTaskWriter {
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
          `INSERT INTO steward_runs (${RUN_COLUMNS}, attemptOf, baseSha, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
          run.baseSha,
          nextUpdatedAt(this.db)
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
      this.db
        .prepare('UPDATE steward_runs SET state = ?, updatedAt = ? WHERE id = ?')
        .run(state, nextUpdatedAt(this.db), id)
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
      // Only a run the recovery still owns may be reattached: `claimRun` put it in `recovering`, and
      // anything that settled it since (a watchdog kill, a person's stop) is a terminal state a
      // spawn result must not overwrite. `updateRunState` refuses the same transition for the same
      // reason; without this predicate the recovery's own late write would silently revive a run the
      // ledger already closed — and the next tick could settle it a second time.
      const { changes } = this.db
        .prepare(
          "UPDATE steward_runs SET state = 'running', pty_id = ?, endedAt = NULL WHERE id = ? AND state = 'recovering'"
        )
        .run(ptyId, id)
      if (Number(changes) === 0) {
        throw new Error(
          `steward ledger run ${id} is no longer recovering; the recovered process is not recorded for it`
        )
      }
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
    // C-M4-22: a run a watchdog recorded ending it settles `failed` whatever this caller observed.
    // The distinction is who is settling, not which state was asked for — so a person's own stop
    // arrives through `settleRunForHuman` instead of relying on the value it happens to pass.
    return this.runSerializedWrite(() =>
      this.settleRunTo(id, state, endedAt ?? Date.now(), event, 'failed')
    )
  }

  /**
   * Close a run because a person — not an observation of the process — decides it ends here
   * (§8.1: 人工 stop 不写失败结论). The watchdog record does not overrule it: the person's stop is
   * a question for them, and it is the only settler that keeps its own state.
   */
  settleRunForHuman(
    id: string,
    at?: number,
    event?: Omit<StewardEvent, 'id' | 'runId'>
  ): FinishRunResult {
    return this.runSerializedWrite(() =>
      this.settleRunTo(id, 'needs-human', at ?? Date.now(), event, 'needs-human')
    )
  }

  /**
   * The one terminal write, corrected when a watchdog has recorded its termination: `failed` for the
   * exit observer (C-M4-22) and `needs-human` for a person's own stop (a question, not a verdict).
   * Named by the caller so neither silently inherits the other's.
   */
  protected settleRunTo(
    id: string,
    state: Exclude<RunState, 'launching' | 'running' | 'recovering'>,
    at: number,
    event: Omit<StewardEvent, 'id' | 'runId'> | undefined,
    watchdogState: 'failed' | 'needs-human'
  ): FinishRunResult {
    // C-M4-22: once the watchdog has written its termination, the exit observer settles `failed`. The
    // read and the write share this transaction, and the termination is written before the kill — so
    // this sees it however the kill lands.
    const settledAs = this.watchdogTerminated(id) ? watchdogState : state
    return this.writeTerminal(id, settledAs, at, event)
  }

  /** The one UPDATE and the event beside it; the caller has already decided the state. */
  private writeTerminal(
    id: string,
    settledAs: Exclude<RunState, 'launching' | 'running' | 'recovering'>,
    at: number,
    event?: Omit<StewardEvent, 'id' | 'runId'>
  ): FinishRunResult {
    const { changes } = this.db
      .prepare(
        `UPDATE steward_runs SET state = ?, endedAt = ?, updatedAt = ?
          WHERE id = ? AND state IN ${IN_FLIGHT_RUN_STATES_SQL}`
      )
      .run(settledAs, at, nextUpdatedAt(this.db), id)
    if (Number(changes) === 0) {
      // No row is a caller bug; a terminal row is a race the CAS decided. The event is still written:
      // it records what happened to the process, not which write got there first.
      const row = this.db.prepare('SELECT state FROM steward_runs WHERE id = ?').get(id)
      if (row === undefined) {
        throw new Error(`steward ledger has no run ${id}`)
      }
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

  /**
   * The same CAS with no correction: a watchdog's own kill and a person's own stop are their own
   * decisions, so their termination record must not overwrite them — it exists for the later settler.
   */
  protected settleRunWithoutRecord(
    id: string,
    state: Exclude<RunState, 'launching' | 'running' | 'recovering'>,
    at: number,
    event?: Omit<StewardEvent, 'id' | 'runId'>
  ): FinishRunResult {
    return this.writeTerminal(id, state, at, event)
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
}

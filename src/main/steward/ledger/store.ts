import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { getAppEnvironment } from '../../../shared/app-environment'
import type SyncDatabase from '../../sqlite/sync-database'
import { STEWARD_LEDGER_CLOSED } from './errors'
import { openLedgerDatabase } from './open-ledger'
import { IN_FLIGHT_RUN_STATES, IN_FLIGHT_RUN_STATES_SQL, TERMINAL_RUN_STATES } from './run-states'
import {
  RUN_COLUMNS,
  requireRow,
  toStewardProject,
  toStewardRun,
  toStewardTask,
  toRunState
} from './rows'
import type { RunState, StewardEvent, StewardProject, StewardRun, StewardTask } from './types'

export { STEWARD_LEDGER_CLOSED, STEWARD_LEDGER_UNREADABLE } from './errors'

/** `startRun` input. `agentArgs`/`agentEnv` are optional so a caller that does not yet have a recipe still records a run; the schema defaults then apply. */
export type StartRunInput = Omit<
  StewardRun,
  'id' | 'state' | 'startedAt' | 'endedAt' | 'agentArgs' | 'agentEnv'
> & {
  id?: string
  agentArgs?: string
  agentEnv?: Record<string, string>
}

export type LedgerStore = {
  close(): void
  getSchemaVersion(): number
  listOpenRuns(): StewardRun[]
  upsertProject(input: Omit<StewardProject, 'createdAt'>): StewardProject
  createTask(input: Omit<StewardTask, 'createdAt' | 'state'>): StewardTask
  /** The project's task with this exact goal, so a caller can find the one it created instead of creating another. */
  findTaskByGoal(projectId: string, goal: string): StewardTask | null
  startRun(input: StartRunInput): { run: StewardRun; created: boolean }
  bindProviderSession(runId: string, providerSessionId: string): void
  /**
   * Move an open run into one of the two still-in-flight states. Recovery uses it to claim a run
   * before spawning. Terminal states are refused: `needs-human` must never be resurrected, and a
   * finished run that runs again is a new run.
   */
  setRunState(id: string, state: 'launching' | 'recovering'): void
  finishRun(
    id: string,
    state: Exclude<RunState, 'launching' | 'running' | 'recovering'>,
    endedAt?: number,
    event?: Omit<StewardEvent, 'id' | 'runId'>
  ): void
  appendEvent(input: Omit<StewardEvent, 'id'>): void
}

export const LEDGER_FILE_NAME = 'steward-ledger.db'

/** Ledger location inside the Orca user data directory; `baseDir` exists so tests (and headless hosts) can point at a temporary directory. */
export function defaultLedgerPath(baseDir?: string): string {
  return join(baseDir ?? getAppEnvironment().getPath('userData'), LEDGER_FILE_NAME)
}

export function openLedger(dbPath: string): LedgerStore {
  return new SqliteLedgerStore(openLedgerDatabase(dbPath))
}

class SqliteLedgerStore implements LedgerStore {
  private closed = false
  private writeInProgress = false

  constructor(private readonly db: SyncDatabase) {}

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.db.close()
  }

  getSchemaVersion(): number {
    this.assertOpen()
    const row = this.db.prepare('PRAGMA user_version').get()
    return Number(row?.user_version ?? 0)
  }

  listOpenRuns(): StewardRun[] {
    this.assertOpen()
    // Only in-flight runs may be recovered: launching/recovering are pre-terminal, while
    // needs-human and archived are terminal and re-listing them would send the same session back
    // into the recovery queue on every boot.
    const rows = this.db
      .prepare(
        `SELECT ${RUN_COLUMNS}
           FROM steward_runs
          WHERE state IN ('launching', 'running', 'recovering')
          ORDER BY startedAt ASC, id ASC`
      )
      .all()
    return rows.map(toStewardRun)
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

  createTask(input: Omit<StewardTask, 'createdAt' | 'state'>): StewardTask {
    return this.runSerializedWrite(() => {
      const task: StewardTask = {
        id: input.id,
        projectId: input.projectId,
        goal: input.goal,
        acceptance: input.acceptance,
        // v1 task state only records "active". Terminal state is derived by aggregating the
        // task's runs, so a freshly created task starts as running and never stores finished.
        state: 'running',
        createdAt: Date.now()
      }
      this.db
        .prepare(
          'INSERT INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(task.id, task.projectId, task.goal, task.acceptance, task.state, task.createdAt)
      return task
    })
  }

  findTaskByGoal(projectId: string, goal: string): StewardTask | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT id, projectId, goal, acceptance, state, createdAt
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
            `SELECT ${RUN_COLUMNS}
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
        agentArgs: input.agentArgs ?? '',
        agentEnv: input.agentEnv ?? {},
        cwd: input.cwd,
        environmentId: input.environmentId,
        state: 'running',
        startedAt: Date.now(),
        endedAt: null
      }
      this.db
        .prepare(
          `INSERT INTO steward_runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          run.id,
          run.taskId,
          run.agent,
          run.providerSessionId,
          run.launchCommand,
          run.cwd,
          run.environmentId,
          run.agentArgs,
          JSON.stringify(run.agentEnv),
          run.state,
          run.startedAt,
          run.endedAt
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

  setRunState(id: string, state: 'launching' | 'recovering'): void {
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
        payload: JSON.stringify({ reason: 'state-change', state, from }),
        at: Date.now()
      })
    })
  }

  finishRun(
    id: string,
    state: Exclude<RunState, 'launching' | 'running' | 'recovering'>,
    endedAt?: number,
    event?: Omit<StewardEvent, 'id' | 'runId'>
  ): void {
    this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare('UPDATE steward_runs SET state = ?, endedAt = ? WHERE id = ?')
        .run(state, endedAt ?? Date.now(), id)
      if (Number(changes) === 0) {
        // Finishing an unknown run would otherwise look like success while nothing was recorded.
        throw new Error(`steward ledger has no run ${id}`)
      }
      // Recovery must never be able to record "needs-human" without the failure event that says
      // why. Both writes share this transaction, so they land together or not at all.
      if (event) {
        this.insertEvent({ ...event, runId: id })
      }
    })
  }

  appendEvent(input: Omit<StewardEvent, 'id'>): void {
    this.runSerializedWrite(() => this.insertEvent(input))
  }

  private insertEvent(input: Omit<StewardEvent, 'id'>): void {
    this.db
      .prepare('INSERT INTO steward_events (runId, kind, payload, at) VALUES (?, ?, ?, ?)')
      .run(input.runId, input.kind, input.payload, input.at)
  }

  /**
   * The single funnel every write goes through. `node:sqlite` is synchronous, so statements from
   * this process cannot interleave; the re-entry guard turns the one case that could (a write
   * issued from inside another write) into an error instead of a torn transaction. `BEGIN
   * IMMEDIATE` takes the database write lock up front, which is what actually serializes writers
   * across connections.
   */
  private runSerializedWrite<T>(operation: () => T): T {
    this.assertOpen()
    if (this.writeInProgress) {
      throw new Error('steward ledger write overlapped another write')
    }
    this.writeInProgress = true
    try {
      // BEGIN belongs inside the try: it can fail on its own (lock contention, closed file), and
      // the guard must be reset on that path too or every later write would report "overlapped".
      this.db.exec('BEGIN IMMEDIATE')
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // SQLite already rolled the transaction back (e.g. after a fatal I/O error).
        }
      }
      throw error
    } finally {
      this.writeInProgress = false
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(STEWARD_LEDGER_CLOSED)
    }
  }
}

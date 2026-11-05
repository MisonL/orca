import { join } from 'node:path'
import { getAppEnvironment } from '../../../shared/app-environment'
import { openLedgerDatabase } from './open-ledger'
import { SerializedRunWriter } from './store-run-writes'
import { RUN_COLUMNS, requireRow, toStewardProject, toStewardRun, toStewardTask } from './rows'
import type { RunState, StewardEvent, StewardProject, StewardRun, StewardTask } from './types'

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
> & {
  id?: string
  agentCommand?: string
  agentArgs?: string
  agentEnv?: Record<string, string>
  /** The daemon session holding this run; omitted or empty means unknown. */
  ptyId?: string
  /** The workspace this run belongs to; omitted or empty means unknown. */
  worktreeId?: string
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

class SqliteLedgerStore extends SerializedRunWriter implements LedgerStore {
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

  appendEvent(input: Omit<StewardEvent, 'id'>): void {
    this.runSerializedWrite(() => this.insertEvent(input))
  }
}

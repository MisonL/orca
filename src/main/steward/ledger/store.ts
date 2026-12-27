import { join } from 'node:path'
import { getAppEnvironment } from '../../../shared/app-environment'
import type SyncDatabase from '../../sqlite/sync-database'
import { openLedgerDatabase } from './open-ledger'
import { nextUpdatedAt } from './ledger-cursor'
import { IN_FLIGHT_RUN_STATES_SQL } from './run-states'
import { SerializedScheduleWriter } from './store-schedules'
import type { TaskCreateInput } from './store-inputs'
import type { LedgerStore, ListRunsOptions } from './store-api'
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
import type {
  StewardEvent,
  StewardProject,
  StewardRun,
  StewardRunSummary,
  StewardTask
} from './types'

export { STEWARD_LEDGER_CLOSED, STEWARD_LEDGER_UNREADABLE } from './errors'

/** `startRun` input. `agentCommand`/`agentArgs`/`agentEnv`/`ptyId`/`worktreeId` are optional so a caller that does not yet have a recipe or a PTY still records a run; the schema defaults then apply. */
export type { StartRunInput } from './store-api'
export type { LedgerStore } from './store-api'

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
  | 'listSuggestions'
  | 'listDismissedSuggestions'
  | 'costUnavailable'
>

export const LEDGER_FILE_NAME = 'steward-ledger.db'

/** How `listRuns` narrows its answer. */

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

class SqliteLedgerStore extends SerializedScheduleWriter implements LedgerStore {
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
          `INSERT INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             worktreeId = excluded.worktreeId,
             kind = excluded.kind,
             updatedAt = excluded.updatedAt`
        )
        .run(
          input.id,
          input.worktreeId,
          input.kind,
          input.permissionLevel,
          Date.now(),
          nextUpdatedAt(this.db)
        )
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
                parentTaskId, handledAt, source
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

  /** One task by id, or null when there is none: look identity reads here, never by scanning. */
  getTask(id: string): StewardTask | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT id, projectId, goal, acceptance, state, createdAt, attemptCount, acceptanceJson,
                parentTaskId, handledAt, source
           FROM steward_tasks
          WHERE id = ?`
      )
      .get(id)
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
                parentTaskId, handledAt, source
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

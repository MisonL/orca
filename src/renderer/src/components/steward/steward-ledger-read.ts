/**
 * The one ledger read the renderer performs, shared by the view and the sidebar badge.
 *
 * There is deliberately no "count only" IPC: M2's contract (§8) exposes lists, and a second counting
 * endpoint would be a second place for the predicate to drift from the list. So the badge reads the
 * same rows the view does and counts them with `countPending`.
 *
 * The read is two questions at once, and they are not the same question:
 *  - a **display window** (`RUNS_LIMIT` / `PROJECT_EVENTS_LIMIT`): what the ledger pane lists. It is
 *    a window on purpose — "the most recent sessions" is what the pane claims to show.
 *  - the **pending set** (`onlyPending`, §2.1): every run the ledger stopped for a person and every
 *    launch that failed, answered or not, with no limit. `needs-human` is terminal and never
 *    deleted, so a blocker older than the window must still light the badge, land the entry tab and
 *    appear in 待你拍板. A count taken from the window would go quietly wrong.
 *
 * Failure is a value, never a throw: the badge must keep its last number and stay quiet, and the view
 * must be able to name the failure instead of showing an empty ledger.
 */
import { OUTCOMES_READ_LIMIT } from '../../../../shared/steward-view-types'
import type {
  StewardProjectEventView,
  StewardProjectView,
  StewardRunOutcomeView,
  StewardRunView,
  StewardScheduleView,
  StewardTaskView
} from '../../../../shared/steward-view-types'
import type { StewardViewErrorCode } from './steward-view-types'
import type { StewardBudgetBasis } from '../../../../shared/steward-run-list-view-types'

/**
 * Sessions the ledger pane lists. This is a **display window** only — the pending set deliberately
 * does not pass through it, so a decision older than this still counts and still lists.
 *
 * It is deliberately not held to `OUTCOMES_READ_LIMIT`: `readOutcomes` batches the ids, so the
 * window may (and currently does) exceed what one outcome read accepts.
 */
export const RUNS_LIMIT = 200
/** Recent project events per project, for the project's history and latest activity. */
export const PROJECT_EVENTS_LIMIT = 20
/** Trailing edge: a burst of ledger writes collapses into one read. */
export const CHANGE_DEBOUNCE_MS = 300

export type StewardLedgerData = {
  projects: StewardProjectView[]
  /** The display window per project: recent notes, permission changes and launch failures. */
  projectEvents: Record<string, StewardProjectEventView[]>
  /** The display window over sessions, newest first. */
  runs: StewardRunView[]
  /** §2.1: every pending run, uncapped. A superset of the pending runs inside `runs`. */
  pendingRuns: StewardRunView[]
  /** §2.1: every pending project event per project, uncapped. */
  pendingProjectEvents: Record<string, StewardProjectEventView[]>
  /** R11B-1: every task the ledger holds, masked goals. Empty when the read failed. */
  tasks: StewardTaskView[]
  /**
   * R11B-9: the task read failed. The sessions are still listed; the task view says it could not be
   * read rather than rendering an empty task list as "no tasks".
   */
  tasksFailed: boolean
  /**
   * R11B-2: the conclusions of the runs in `runs`, by run id. A failed read is an empty map plus
   * `outcomesFailed`, so a session never reads as "not done" because its conclusion was unreadable.
   */
  outcomes: Record<string, StewardRunOutcomeView>
  outcomesFailed: boolean
  /**
   * M4 §5.4: every timer the ledger holds, oldest first. A failed read is an empty list plus
   * `schedulesFailed`, so the pane says it could not be read rather than “no timers”.
   */
  schedules: StewardScheduleView[]
  schedulesFailed: boolean
  /** §9: ended runs whose budgets settled or will settle at the estimate. */
  unpricedEndedRuns: number
  /**
   * §9: how the judging host counts the day's budget, as that host recorded it. Null keeps
   * "nobody recorded one" distinct from a claim, so the briefing never guesses on a viewer.
   */
  budgetBasis: StewardBudgetBasis | null
}

export type StewardLedgerRead =
  | { ok: true; data: StewardLedgerData }
  | { ok: false; code: StewardViewErrorCode }

/**
 * R11B-2: the conclusions of the runs just read. A failure is an empty answer, never a throw: the
 * task view then says conclusions could not be read instead of calling every run "not done".
 *
 * The IPC answers at most `OUTCOMES_READ_LIMIT` ids per call, and the display window is larger, so
 * the ids go in batches and the answers are merged. One refused batch fails the whole read: a
 * partial map would read as "these runs have no conclusion", which is the claim this must not make.
 */
async function readOutcomes(
  runs: readonly StewardRunView[]
): Promise<{ outcomes: Record<string, StewardRunOutcomeView>; failed: boolean }> {
  if (runs.length === 0) {
    return { outcomes: {}, failed: false }
  }
  const outcomes: Record<string, StewardRunOutcomeView> = {}
  try {
    for (let start = 0; start < runs.length; start += OUTCOMES_READ_LIMIT) {
      const batch = runs.slice(start, start + OUTCOMES_READ_LIMIT).map((run) => run.id)
      const result = await window.api.steward.listOutcomes({ runIds: batch })
      if ('error' in result) {
        return { outcomes: {}, failed: true }
      }
      for (const outcome of result.outcomes) {
        outcomes[outcome.runId] = outcome
      }
    }
    return { outcomes, failed: false }
  } catch {
    return { outcomes: {}, failed: true }
  }
}

export async function readStewardLedger(): Promise<StewardLedgerRead> {
  try {
    const projectsResult = await window.api.steward.listProjects()
    if ('error' in projectsResult) {
      return { ok: false, code: projectsResult.error.code }
    }
    const projects = projectsResult.projects
    // R11B-9: the tasks ride the same refresh cycle as the projects and sessions. A task read that
    // refuses is a value here, not a reason to blank the ledger.
    const [runsResult, pendingRunsResult, tasksResult, schedulesResult, ...eventResults] =
      await Promise.all([
        window.api.steward.listRuns({ limit: RUNS_LIMIT }),
        window.api.steward.listRuns({ onlyPending: true }),
        window.api.steward.listTasks().catch(() => null),
        window.api.steward.listSchedules().catch(() => null),
        ...projects.flatMap((project) => [
          window.api.steward.listProjectEvents({
            projectId: project.id,
            limit: PROJECT_EVENTS_LIMIT
          }),
          window.api.steward.listProjectEvents({ projectId: project.id, onlyPending: true })
        ])
      ])
    if ('error' in runsResult) {
      return { ok: false, code: runsResult.error.code }
    }
    if ('error' in pendingRunsResult) {
      return { ok: false, code: pendingRunsResult.error.code }
    }
    const projectEvents: Record<string, StewardProjectEventView[]> = {}
    const pendingProjectEvents: Record<string, StewardProjectEventView[]> = {}
    for (const [index, project] of projects.entries()) {
      const eventsResult = eventResults[index * 2]
      const pendingEventsResult = eventResults[index * 2 + 1]
      if (!eventsResult || !pendingEventsResult) {
        return { ok: false, code: 'steward_read_failed' }
      }
      if ('error' in eventsResult) {
        return { ok: false, code: eventsResult.error.code }
      }
      if ('error' in pendingEventsResult) {
        return { ok: false, code: pendingEventsResult.error.code }
      }
      projectEvents[project.id] = eventsResult.events
      pendingProjectEvents[project.id] = pendingEventsResult.events
    }
    // Asked about the runs just read, so the two never describe different windows (R11B-2).
    const outcomeRead = await readOutcomes(runsResult.runs)
    return {
      ok: true,
      data: {
        projects,
        projectEvents,
        runs: runsResult.runs,
        pendingRuns: pendingRunsResult.runs,
        pendingProjectEvents,
        tasks: tasksResult !== null && !('error' in tasksResult) ? tasksResult.tasks : [],
        tasksFailed: tasksResult === null || 'error' in tasksResult,
        outcomes: outcomeRead.outcomes,
        outcomesFailed: outcomeRead.failed,
        schedules:
          schedulesResult !== null && !('error' in schedulesResult)
            ? schedulesResult.schedules
            : [],
        schedulesFailed: schedulesResult === null || 'error' in schedulesResult,
        unpricedEndedRuns: runsResult.unpricedEndedRuns,
        budgetBasis: runsResult.budgetBasis ?? null
      }
    }
  } catch {
    return { ok: false, code: 'steward_read_failed' }
  }
}

/**
 * Window rows with the pending copies folded in: the pane that answers "what is waiting" must see
 * the whole queue, and must see the newest copy of a row it also holds (the pending read is the one
 * filtered by the same predicate that will list it). Order is the window's, then anything the window
 * dropped, in the pending read's own order; an id appears once.
 */
export function mergePendingRuns(
  runs: readonly StewardRunView[],
  pending: readonly StewardRunView[]
): StewardRunView[] {
  return mergeById(runs, pending, (run) => run.id)
}

/** The same fold per project; projects with nothing pending keep their window rows unchanged. */
export function mergePendingProjectEvents(
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>,
  pendingProjectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
): Record<string, StewardProjectEventView[]> {
  const merged: Record<string, StewardProjectEventView[]> = {}
  for (const [projectId, events] of Object.entries(projectEvents)) {
    merged[projectId] = mergeById(
      events,
      pendingProjectEvents[projectId] ?? [],
      (event) => event.id
    )
  }
  for (const [projectId, events] of Object.entries(pendingProjectEvents)) {
    if (merged[projectId] === undefined) {
      merged[projectId] = mergeById([], events, (event) => event.id)
    }
  }
  return merged
}

function mergeById<T>(
  rows: readonly T[],
  pending: readonly T[],
  idOf: (row: T) => string | number
): T[] {
  const pendingById = new Map(pending.map((row) => [idOf(row), row]))
  const seen = new Set<string | number>()
  const merged: T[] = []
  for (const row of rows) {
    const id = idOf(row)
    if (seen.has(id)) {
      continue
    }
    seen.add(id)
    merged.push(pendingById.get(id) ?? row)
  }
  for (const row of pending) {
    const id = idOf(row)
    if (seen.has(id)) {
      continue
    }
    seen.add(id)
    merged.push(row)
  }
  return merged
}

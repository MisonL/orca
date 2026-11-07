/**
 * The one ledger read the renderer performs, shared by the view and the sidebar badge.
 *
 * There is deliberately no "count only" IPC: M2's contract (§8) exposes lists, and a second counting
 * endpoint would be a second place for the predicate to drift from the list. So the badge reads the
 * same rows with the same limits as the view and counts them with `countPending`.
 *
 * Failure is a value, never a throw: the badge must keep its last number and stay quiet, and the view
 * must be able to name the failure instead of showing an empty ledger.
 */
import type {
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import type { StewardViewErrorCode } from './steward-view-types'

/** Sessions the ledger pane lists; the whole M2 ledger fits in one read at this size. */
export const RUNS_LIMIT = 200
/** Enough project events per project to show the latest launch failure or note. */
export const PROJECT_EVENTS_LIMIT = 20
/** Trailing edge: a burst of ledger writes collapses into one read. */
export const CHANGE_DEBOUNCE_MS = 300

export type StewardLedgerData = {
  projects: StewardProjectView[]
  projectEvents: Record<string, StewardProjectEventView[]>
  runs: StewardRunView[]
}

export type StewardLedgerRead =
  | { ok: true; data: StewardLedgerData }
  | { ok: false; code: StewardViewErrorCode }

export async function readStewardLedger(): Promise<StewardLedgerRead> {
  try {
    const projectsResult = await window.api.steward.listProjects()
    if ('error' in projectsResult) {
      return { ok: false, code: projectsResult.error.code }
    }
    const projects = projectsResult.projects
    const [runsResult, ...eventResults] = await Promise.all([
      window.api.steward.listRuns({ limit: RUNS_LIMIT }),
      ...projects.map((project) =>
        window.api.steward.listProjectEvents({
          projectId: project.id,
          limit: PROJECT_EVENTS_LIMIT
        })
      )
    ])
    if ('error' in runsResult) {
      return { ok: false, code: runsResult.error.code }
    }
    const projectEvents: Record<string, StewardProjectEventView[]> = {}
    for (const [index, project] of projects.entries()) {
      const eventsResult = eventResults[index]
      if (!eventsResult) {
        return { ok: false, code: 'steward_read_failed' }
      }
      if ('error' in eventsResult) {
        return { ok: false, code: eventsResult.error.code }
      }
      projectEvents[project.id] = eventsResult.events
    }
    return { ok: true, data: { projects, projectEvents, runs: runsResult.runs } }
  } catch {
    return { ok: false, code: 'steward_read_failed' }
  }
}

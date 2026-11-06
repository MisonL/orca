import { ipcMain } from 'electron'
import { emitStewardChanged, setStewardChangeNotifier } from '../steward/ledger/change-notifier'
import { getLedger } from '../steward/ledger/ledger-singleton'
import type { LedgerStore } from '../steward/ledger/store'
import type {
  StewardEvent,
  StewardProject,
  StewardProjectEvent,
  StewardRunSummary
} from '../steward/ledger/types'
import type {
  StewardAddNoteArgs,
  StewardChangedPayload,
  StewardError,
  StewardEventView,
  StewardGetRunArgs,
  StewardGetRunResult,
  StewardListProjectEventsArgs,
  StewardListProjectEventsResult,
  StewardListProjectsResult,
  StewardListRunsArgs,
  StewardListRunsResult,
  StewardPermissionLevel,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView,
  StewardSetProjectPermissionArgs,
  StewardWriteResult
} from '../../shared/steward-view-types'
import { sendToTrustedUIRenderer } from './ui'

/** How many of a run's newest events the detail view gets; same cap the CLI's `show` prints. */
const RECENT_EVENT_LIMIT = 20

/** The ledger answered, but with a refusal: the renderer localizes `code`, so no copy crosses IPC. */
const LEDGER_UNAVAILABLE: StewardError = { error: { code: 'steward_ledger_unavailable' } }
const LEDGER_UNREADABLE: StewardError = { error: { code: 'steward_ledger_unreadable' } }
const INVALID_INPUT: StewardError = { error: { code: 'steward_invalid_input' } }
const PROJECT_NOT_FOUND: StewardError = { error: { code: 'steward_project_not_found' } }
const RUN_NOT_FOUND: StewardError = { error: { code: 'steward_run_not_found' } }

/**
 * Run every request against the live ledger. A missing ledger is its own answer — the renderer must
 * be able to tell "the ledger is not open yet" from "the query failed" — and a store failure becomes
 * a code instead of an exception, because a thrown handler would arrive at the renderer as an opaque
 * "Error invoking remote method".
 */
function withLedger<T>(read: (ledger: LedgerStore) => T): T | StewardError {
  const ledger = getLedger()
  if (ledger === null) {
    return LEDGER_UNAVAILABLE
  }
  try {
    return read(ledger)
  } catch (error) {
    console.error('[steward] ledger request failed:', error)
    return LEDGER_UNREADABLE
  }
}

export function registerStewardHandlers(): void {
  // The subscriber is process-wide and last-install-wins, so registering twice replaces the push
  // target instead of stacking a second one. The payload is exactly `{ scope, projectId? }`.
  setStewardChangeNotifier((scope, projectId) => {
    const payload: StewardChangedPayload =
      projectId === undefined ? { scope } : { scope, projectId }
    sendToTrustedUIRenderer('steward:changed', payload)
  })

  ipcMain.handle('steward:listProjects', (): StewardListProjectsResult =>
    withLedger((ledger) => ({ projects: ledger.listProjects().map(toProjectView) }))
  )

  ipcMain.handle(
    'steward:listProjectEvents',
    (_event, args?: StewardListProjectEventsArgs): StewardListProjectEventsResult => {
      const projectId = args?.projectId
      if (!isNonBlankString(projectId) || !isOptionalLimit(args?.limit)) {
        return INVALID_INPUT
      }
      const includePayload = args?.includePayload === true
      return withLedger((ledger) => ({
        events: ledger
          .listProjectEvents(projectId, args?.limit)
          .map((event) => toProjectEventView(event, includePayload))
      }))
    }
  )

  ipcMain.handle(
    'steward:listRuns',
    (_event, args?: StewardListRunsArgs): StewardListRunsResult => {
      const projectId = args?.projectId
      if (projectId !== undefined && !isNonBlankString(projectId)) {
        return INVALID_INPUT
      }
      if (!isOptionalLimit(args?.limit)) {
        return INVALID_INPUT
      }
      const includeSensitive = args?.includeSensitive === true
      const limit = args?.limit
      return withLedger((ledger) => {
        // The store cannot filter by project, so a project-scoped list is filtered here and only
        // then capped: capping first would drop the newest runs of the requested project.
        const runs = ledger.listRuns({
          onlyOpen: args?.onlyOpen === true,
          ...(projectId === undefined && limit !== undefined ? { limit } : {})
        })
        const scoped =
          projectId === undefined ? runs : runs.filter((run) => run.projectId === projectId)
        const capped = limit === undefined ? scoped : scoped.slice(0, limit)
        return { runs: capped.map((run) => toRunView(run, includeSensitive)) }
      })
    }
  )

  ipcMain.handle(
    'steward:getRun',
    (_event, args?: StewardGetRunArgs): StewardGetRunResult | StewardError => {
      const runId = args?.runId
      if (!isNonBlankString(runId)) {
        return INVALID_INPUT
      }
      const includeSensitive = args?.includeSensitive === true
      return withLedger((ledger) => {
        const run = ledger.getRun(runId)
        if (run === null) {
          return RUN_NOT_FOUND
        }
        return {
          run: toRunView(run, includeSensitive),
          events: ledger
            .listEvents(runId, RECENT_EVENT_LIMIT)
            .map((event) => toEventView(event, includeSensitive))
        }
      })
    }
  )

  ipcMain.handle(
    'steward:setProjectPermission',
    (_event, args?: StewardSetProjectPermissionArgs): StewardWriteResult => {
      const projectId = args?.projectId
      const level = args?.level
      if (!isNonBlankString(projectId) || !isPermissionLevel(level)) {
        return INVALID_INPUT
      }
      const result = withLedger<StewardWriteResult>((ledger) => {
        // `setProjectPermission` throws on an unknown row; answer it as a code instead of letting it
        // cross IPC. The pre-check makes that code exact without matching error text.
        if (ledger.getProject(projectId) === null) {
          return PROJECT_NOT_FOUND
        }
        ledger.setProjectPermission(projectId, level)
        return { ok: true }
      })
      if ('ok' in result) {
        emitStewardChanged('project', projectId)
      }
      return result
    }
  )

  ipcMain.handle('steward:addNote', (_event, args?: StewardAddNoteArgs): StewardWriteResult => {
    const projectId = args?.projectId
    const text = args?.text
    // M2 notes always belong to a project, and an empty note would be an event that says nothing.
    // Whitespace-only is empty; otherwise the text is stored exactly as written, never trimmed.
    if (!isNonBlankString(projectId) || typeof text !== 'string' || text.trim().length === 0) {
      return INVALID_INPUT
    }
    const result = withLedger<StewardWriteResult>((ledger) => {
      // `addProjectNote` writes no FK-checked row; refusing here keeps orphan notes out of the log.
      if (ledger.getProject(projectId) === null) {
        return PROJECT_NOT_FOUND
      }
      ledger.addProjectNote(projectId, text)
      return { ok: true }
    })
    if ('ok' in result) {
      emitStewardChanged('project', projectId)
    }
    return result
  })
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isOptionalLimit(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0)
}

function isPermissionLevel(value: unknown): value is StewardPermissionLevel {
  return value === 'restricted' || value === 'standard' || value === 'full'
}

/**
 * Projects as the ledger holds them. Ordering by "last activity" is the view's job: it already
 * fetches runs and project events, which carry the timestamps this row does not.
 */
function toProjectView(project: StewardProject): StewardProjectView {
  return {
    id: project.id,
    worktreeId: project.worktreeId,
    kind: project.kind,
    permissionLevel: project.permissionLevel,
    createdAt: project.createdAt
  }
}

function toRunView(run: StewardRunSummary, includeSensitive: boolean): StewardRunView {
  const view: StewardRunView = {
    id: run.id,
    state: run.state,
    taskId: run.taskId,
    projectId: run.projectId,
    ptyId: run.ptyId,
    worktreeId: run.worktreeId,
    cwd: run.cwd,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt
  }
  return includeSensitive
    ? {
        ...view,
        agentCommand: run.agentCommand,
        agentArgs: run.agentArgs,
        agentEnv: run.agentEnv,
        launchCommand: run.launchCommand
      }
    : view
}

function toEventView(event: StewardEvent, includeSensitive: boolean): StewardEventView {
  const view: StewardEventView = {
    id: event.id,
    runId: event.runId,
    kind: event.kind,
    at: event.at,
    payloadBytes: Buffer.byteLength(event.payload, 'utf8')
  }
  return includeSensitive ? { ...view, payload: event.payload } : view
}

function toProjectEventView(
  event: StewardProjectEvent,
  includePayload: boolean
): StewardProjectEventView {
  const view: StewardProjectEventView = {
    id: event.id,
    projectId: event.projectId,
    kind: event.kind,
    at: event.at,
    payloadBytes: Buffer.byteLength(event.payload, 'utf8')
  }
  return includePayload ? { ...view, payload: event.payload } : view
}

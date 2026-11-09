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
import {
  isPendingProjectEventView,
  isPendingRunView,
  type StewardAddNoteArgs,
  type StewardChangedPayload,
  type StewardError,
  type StewardEventView,
  type StewardGetRunArgs,
  type StewardGetRunResult,
  type StewardListProjectEventsArgs,
  type StewardListProjectEventsResult,
  type StewardListProjectsResult,
  type StewardListRunsArgs,
  type StewardListRunsResult,
  type StewardPermissionLevel,
  type StewardProjectEventView,
  type StewardProjectView,
  type StewardRunView,
  type StewardRunExit,
  type StewardSetDecisionHandledArgs,
  type StewardSetProjectPermissionArgs,
  type StewardWriteResult
} from '../../shared/steward-view-types'
import { exitFromEvents, RECENT_EVENT_LIMIT, runExit } from './steward-run-exit'
import { sendToTrustedUIRenderer } from './ui'

/** The ledger answered, but with a refusal: the renderer localizes `code`, so no copy crosses IPC. */
const LEDGER_UNAVAILABLE: StewardError = { error: { code: 'steward_ledger_unavailable' } }
const LEDGER_UNREADABLE: StewardError = { error: { code: 'steward_ledger_unreadable' } }
const INVALID_INPUT: StewardError = { error: { code: 'steward_invalid_input' } }
const PROJECT_NOT_FOUND: StewardError = { error: { code: 'steward_project_not_found' } }
const RUN_NOT_FOUND: StewardError = { error: { code: 'steward_run_not_found' } }
const EVENT_NOT_FOUND: StewardError = { error: { code: 'steward_event_not_found' } }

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
      if (
        !isNonBlankString(projectId) ||
        !isOptionalLimit(args?.limit) ||
        !isOptionalBoolean(args?.onlyPending)
      ) {
        return INVALID_INPUT
      }
      const onlyPending = args?.onlyPending === true
      return withLedger((ledger) => ({
        // `onlyPending` answers "what is still owed an answer", which must never be truncated: a
        // display limit here would let the badge and the decisions list undercount the ledger.
        events: (onlyPending
          ? ledger.listProjectEvents(projectId).filter(isPendingProjectEventView)
          : ledger.listProjectEvents(projectId, args?.limit)
        ).map(toProjectEventView)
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
      if (!isOptionalLimit(args?.limit) || !isOptionalBoolean(args?.onlyPending)) {
        return INVALID_INPUT
      }
      const includeSensitive = args?.includeSensitive === true
      const limit = args?.limit
      const onlyPending = args?.onlyPending === true
      return withLedger((ledger) => {
        // "Who is still waiting" is a property of the whole ledger, not of a display window: the
        // read is unfiltered, unlimited and state-agnostic, and the pending rule is applied here
        // with the same shared predicate the renderer counts with. `limit` and `onlyOpen` are
        // deliberately ignored — `needs-human` is not an open state, so the combination means
        // nothing, and spec §8 promises the pending answer is complete.
        if (onlyPending) {
          const pending = ledger.listRuns({}).filter(isPendingRunView)
          const scoped =
            projectId === undefined ? pending : pending.filter((run) => run.projectId === projectId)
          return {
            runs: scoped.map((run) => toRunView(run, includeSensitive, runExit(ledger, run.id)))
          }
        }
        // The store cannot filter by project, so a project-scoped list is filtered here and only
        // then capped: capping first would drop the newest runs of the requested project.
        const runs = ledger.listRuns({
          onlyOpen: args?.onlyOpen === true,
          ...(projectId === undefined && limit !== undefined ? { limit } : {})
        })
        const scoped =
          projectId === undefined ? runs : runs.filter((run) => run.projectId === projectId)
        const capped = limit === undefined ? scoped : scoped.slice(0, limit)
        // One small extra query per run buys the exit projection. M2 lists at most a few hundred
        // runs from a local SQLite file, so the cost is accepted rather than pre-joined in the store.
        return {
          runs: capped.map((run) => toRunView(run, includeSensitive, runExit(ledger, run.id)))
        }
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
        // One read feeds both the event list and the exit projection.
        const events = ledger.listEvents(runId, RECENT_EVENT_LIMIT)
        return {
          run: toRunView(run, includeSensitive, exitFromEvents(events)),
          events: events.map((event) => toEventView(event, includeSensitive))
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

  ipcMain.handle(
    'steward:setDecisionHandled',
    (_event, args?: StewardSetDecisionHandledArgs): StewardWriteResult => {
      const runId = args?.runId
      const projectEventId = args?.projectEventId
      const handled = args?.handled
      // §3.1.1: the two ids are mutually exclusive — both or neither is a malformed request — and a
      // given id must be the right shape for its kind.
      if (typeof handled !== 'boolean') {
        return INVALID_INPUT
      }
      if ((runId === undefined) === (projectEventId === undefined)) {
        return INVALID_INPUT
      }
      if (runId !== undefined && !isNonBlankString(runId)) {
        return INVALID_INPUT
      }
      if (projectEventId !== undefined && !isEventId(projectEventId)) {
        return INVALID_INPUT
      }
      if (runId !== undefined) {
        const runResult = withLedger<StewardWriteResult>((ledger) => {
          // The pre-check makes the code exact; `setRunHandled` throwing would otherwise arrive as
          // `steward_ledger_unreadable` and misreport a missing run as a broken ledger.
          if (ledger.getRun(runId) === null) {
            return RUN_NOT_FOUND
          }
          ledger.setRunHandled(runId, handled)
          return { ok: true }
        })
        if ('ok' in runResult) {
          emitStewardChanged('run')
        }
        return runResult
      }
      const eventResult = withLedger<{ ok: true; projectId: string } | StewardError>((ledger) => {
        const event = ledger.getProjectEvent(projectEventId ?? 0)
        if (event === null) {
          return EVENT_NOT_FOUND
        }
        ledger.setProjectEventHandled(projectEventId ?? 0, handled)
        return { ok: true, projectId: event.projectId }
      })
      // The push names the project whose events changed; the run path names no project at all.
      if ('ok' in eventResult) {
        emitStewardChanged('project', eventResult.projectId)
        return { ok: true }
      }
      return eventResult
    }
  )
}

function isEventId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isOptionalLimit(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0)
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean'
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

function toRunView(
  run: StewardRunSummary,
  includeSensitive: boolean,
  exit: StewardRunExit | null
): StewardRunView {
  const view: StewardRunView = {
    id: run.id,
    state: run.state,
    taskId: run.taskId,
    projectId: run.projectId,
    ptyId: run.ptyId,
    worktreeId: run.worktreeId,
    cwd: run.cwd,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    handled: run.handled,
    exit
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

function toProjectEventView(event: StewardProjectEvent): StewardProjectEventView {
  return {
    id: event.id,
    projectId: event.projectId,
    kind: event.kind,
    at: event.at,
    payloadBytes: Buffer.byteLength(event.payload, 'utf8'),
    handled: event.handled,
    // Project-event payloads are non-sensitive by construction (`{from,to}` / `{text}` /
    // `{reason,cause}`), so the decisions pane never has to opt in to see why something failed.
    payload: event.payload
  }
}

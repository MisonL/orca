import { randomUUID } from 'node:crypto'
import { ipcMain } from 'electron'
import { SENSITIVE_PLACEHOLDER, toDecisionView } from '../../shared/steward-decision-view'
import { isStewardHumanAction } from '../../shared/steward-m3-types'
import type { StewardTask } from '../steward/ledger/types'
import { emitStewardChanged } from '../steward/ledger/change-notifier'
import { getLedger } from '../steward/ledger/ledger-singleton'
import { getRouterActions } from '../steward/router/router-actions'
import {
  OUTCOMES_READ_LIMIT,
  type StewardError,
  type StewardHumanActionArgs,
  type StewardListDecisionsArgs,
  type StewardListDecisionsResult,
  type StewardListOutcomesArgs,
  type StewardListOutcomesResult,
  type StewardListTasksArgs,
  type StewardListTasksResult,
  type StewardRunOutcomeView,
  type StewardSubmitMessageArgs,
  type StewardTaskView,
  type StewardWriteResult
} from '../../shared/steward-view-types'
import {
  INVALID_INPUT,
  isNonBlankString,
  isOptionalBoolean,
  isOptionalLimit,
  isOptionalNonBlankString,
  isOptionalPositiveInteger,
  isOptionalString,
  PROJECT_NOT_FOUND,
  withLedger
} from './steward-ipc-support'

/**
 * M3's channels: the decisions read, the message entry and the one answer path every card action
 * goes through (R11-7, R11-8), plus the two read-only projections the project ledger's task view
 * needs — tasks and run outcomes (R11B-1, R11B-2). They live apart from the M2 handlers only because
 * the registrar would otherwise exceed the file-size ratchet; the contract is
 * `registerStewardHandlers`, which installs both halves.
 */

/** The decisions listing's default and its cap (R11-8). */
const DECISIONS_LIMIT = 50
/** No router is running, so nothing can be judged. */
const ROUTER_UNAVAILABLE: StewardError = { error: { code: 'steward_router_unavailable' } }
/** The router refused the answer. The exception itself stays in the main log. */
const ACTION_REFUSED: StewardError = { error: { code: 'steward_action_refused' } }

export function registerStewardM3Handlers(): void {
  ipcMain.handle(
    'steward:listDecisions',
    (_event, args?: StewardListDecisionsArgs): StewardListDecisionsResult => {
      const projectId = args?.projectId
      // A missing limit is the default; the cap is the same number, so the view never has to trim.
      const limit = Math.min(args?.limit ?? DECISIONS_LIMIT, DECISIONS_LIMIT)
      if (
        !isOptionalNonBlankString(projectId) ||
        !isOptionalLimit(args?.limit) ||
        !isOptionalBoolean(args?.includeSensitive)
      ) {
        return INVALID_INPUT
      }
      const includeSensitive = args?.includeSensitive === true
      return withLedger((ledger) => {
        // `toDecisionView` is the CLI's own output layer (R11-4): one masking rule for the terminal
        // and the screen, and `snapshotJson` is left out of the view on purpose.
        const decisions = ledger.listDecisions({
          ...(projectId === undefined ? {} : { projectId }),
          limit
        })
        return {
          decisions: decisions.map((decision) => toDecisionView(decision, includeSensitive))
        }
      })
    }
  )

  ipcMain.handle(
    'steward:submitMessage',
    async (_event, args?: StewardSubmitMessageArgs): Promise<StewardWriteResult> => {
      const projectId = args?.projectId
      const text = args?.text
      // An empty message would be a judgement about nothing; whitespace-only is empty.
      if (!isNonBlankString(projectId) || typeof text !== 'string' || text.trim().length === 0) {
        return INVALID_INPUT
      }
      const project = withLedger((ledger) => ledger.getProject(projectId))
      if (project === null) {
        return PROJECT_NOT_FOUND
      }
      if ('error' in project) {
        return project
      }
      const router = getRouterActions()
      if (router === null) {
        return ROUTER_UNAVAILABLE
      }
      // A fresh id per call (R11-7): sending the same words twice is two judgements, not a redelivery.
      const refused = await judged(() =>
        router.submit({
          kind: 'message',
          id: `message:${projectId}:${randomUUID()}`,
          projectId,
          text
        })
      )
      if (refused !== null) {
        return refused
      }
      emitStewardChanged('project', projectId)
      return { ok: true }
    }
  )

  ipcMain.handle(
    'steward:humanAction',
    async (_event, args?: StewardHumanActionArgs): Promise<StewardWriteResult> => {
      if (
        !isHumanActionArgs(args) ||
        !isNonBlankString(args.targetId) ||
        !isOptionalPositiveInteger(args.decisionId) ||
        !isOptionalString(args.feedback)
      ) {
        return INVALID_INPUT
      }
      const router = getRouterActions()
      if (router === null) {
        return ROUTER_UNAVAILABLE
      }
      const refused = await judged(() =>
        router.handleHumanAction({
          action: args.action,
          targetId: args.targetId,
          ...(args.decisionId === undefined ? {} : { decisionId: args.decisionId }),
          ...(args.feedback === undefined ? {} : { feedback: args.feedback })
        })
      )
      if (refused !== null) {
        return refused
      }
      // R11-6: the project is the card's own, never a guess. A run-named target carries none.
      const projectId = projectOfTarget(args.targetId)
      emitStewardChanged(projectId === null ? 'run' : 'project', projectId ?? undefined)
      return { ok: true }
    }
  )

  registerStewardTaskReadHandlers()
}

/**
 * The ledger read by task (R11B-1) and the run outcomes (R11B-2): the two reads the project ledger's
 * task view needs, and nothing that writes. They live here rather than in the M2 registrar because
 * they are M3's window on the ledger, and both are pure projections of rows the ledger already holds.
 */
function registerStewardTaskReadHandlers(): void {
  ipcMain.handle(
    'steward:listTasks',
    (_event, args?: StewardListTasksArgs): StewardListTasksResult => {
      const projectId = args?.projectId
      if (!isOptionalNonBlankString(projectId) || !isOptionalBoolean(args?.includeSensitive)) {
        return INVALID_INPUT
      }
      const includeSensitive = args?.includeSensitive === true
      return withLedger((ledger) => {
        // The store lists every task; a project-scoped read is filtered here, like `listRuns`.
        const tasks = ledger.listTasks()
        const scoped =
          projectId === undefined ? tasks : tasks.filter((task) => task.projectId === projectId)
        return { tasks: scoped.map((task) => toTaskView(task, includeSensitive)) }
      })
    }
  )

  ipcMain.handle(
    'steward:listOutcomes',
    (_event, args?: StewardListOutcomesArgs): StewardListOutcomesResult => {
      const runIds = args?.runIds
      if (!isRunIds(runIds)) {
        return INVALID_INPUT
      }
      return withLedger((ledger) => {
        // One row per run: a repeated id is one question, and a run the ledger has no conclusion for
        // is simply absent, which the view reads as "no conclusion yet" (R11B-2).
        const outcomes: StewardRunOutcomeView[] = []
        for (const runId of new Set(runIds)) {
          const outcome = ledger.getOutcome(runId)
          if (outcome !== null) {
            outcomes.push({
              runId: outcome.runId,
              outcome: outcome.outcome,
              decidedBy: outcome.decidedBy,
              at: outcome.at
            })
          }
        }
        return { outcomes }
      })
    }
  )
}

/** A task row as the view reads it: `goal` becomes `summary`, masked unless the caller opted in. */
function toTaskView(task: StewardTask, includeSensitive: boolean): StewardTaskView {
  return {
    id: task.id,
    projectId: task.projectId,
    state: task.state,
    createdAt: task.createdAt,
    attemptCount: task.attemptCount,
    summary: includeSensitive ? task.goal : task.goal === '' ? '' : SENSITIVE_PLACEHOLDER
  }
}

/**
 * At most `OUTCOMES_READ_LIMIT` non-blank run ids. The cap is a request bound, not a display window:
 * the caller can ask again for the rest, and every id is an exact key rather than a filter.
 */
function isRunIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= OUTCOMES_READ_LIMIT &&
    value.every((runId) => isNonBlankString(runId))
  )
}

/**
 * Run one router call and turn a throw into a code. The exception text is logged here and never
 * returned: it names card ids and rule names for the operator, not for the renderer. `null` means
 * the call finished.
 */
async function judged(act: () => Promise<unknown>): Promise<StewardError | null> {
  try {
    await act()
    return null
  } catch (error) {
    console.error('[steward] router refused the request:', error)
    return ACTION_REFUSED
  }
}

/**
 * The project a card target belongs to: `event:<id>` or a bare id. A run names none. The answer has
 * already been recorded by the time this runs, so a ledger that throws here must not turn a success
 * into a rejected IPC call — an unknown project degrades to a `run` push, never a guess.
 */
function projectOfTarget(targetId: string): string | null {
  const match = /^(?:event:)?(\d+)$/.exec(targetId)
  if (match === null) {
    return null
  }
  try {
    return getLedger()?.getProjectEvent(Number(match[1]))?.projectId ?? null
  } catch (error) {
    console.error('[steward] the answered card’s project could not be read:', error)
    return null
  }
}

function isHumanActionArgs(args: unknown): args is StewardHumanActionArgs {
  return (
    typeof args === 'object' &&
    args !== null &&
    isStewardHumanAction((args as { action?: unknown }).action)
  )
}

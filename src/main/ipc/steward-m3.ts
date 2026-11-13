import { randomUUID } from 'node:crypto'
import { ipcMain } from 'electron'
import { toDecisionView } from '../../shared/steward-decision-view'
import { isStewardHumanAction } from '../../shared/steward-m3-types'
import { emitStewardChanged } from '../steward/ledger/change-notifier'
import { getLedger } from '../steward/ledger/ledger-singleton'
import { getRouterActions } from '../steward/router/router-actions'
import type {
  StewardError,
  StewardHumanActionArgs,
  StewardListDecisionsArgs,
  StewardListDecisionsResult,
  StewardSubmitMessageArgs,
  StewardWriteResult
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
 * M3's three channels (R11-7, R11-8): the decisions read, the message entry and the one answer path
 * every card action goes through. They live apart from the M2 handlers only because the registrar
 * would otherwise exceed the file-size ratchet; the contract is `registerStewardHandlers`, which
 * installs both halves.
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

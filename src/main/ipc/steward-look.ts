/**
 * The look channels (M5 §4.6/§4.7): the suggestions a look left and its per-project state, plus the
 * two lifecycle writes and the person's re-open. Desktop-local writes — §6.2's remote surface stays
 * at two methods, so a paired orcad never exposes these.
 *
 * The lifecycle rules live in the store (`dismissSuggestion`/`markSuggestionStarted` only move an
 * open row; `clearLookPause` also resets the streak), so these handlers validate shapes and map
 * answers, they do not decide.
 */
import { ipcMain } from 'electron'
import type { StewardError, StewardWriteResult } from '../../shared/steward-view-types'
import type {
  StewardClearLookAroundPauseArgs,
  StewardListSuggestionsArgs,
  StewardListSuggestionsResult,
  StewardLookStatusResult,
  StewardLookStatusView,
  StewardStartSuggestionResult,
  StewardSuggestionTargetArgs,
  StewardSuggestionView
} from '../../shared/steward-look-view-types'
import type { SuggestionRow } from '../steward/ledger/store-suggestions'
import type { LedgerStore } from '../steward/ledger/store'
import {
  INVALID_INPUT,
  isEventId,
  isNonBlankString,
  isOptionalNonBlankString,
  PROJECT_NOT_FOUND,
  withLedger
} from './steward-ipc-support'

/** The row is gone, or a lifecycle write found it no longer open (both writes are open-only). */
const SUGGESTION_NOT_FOUND: StewardError = { error: { code: 'steward_suggestion_not_found' } }

/** The row as the view reads it: one field list for the IPC answer, pinned by a test. */
export function toSuggestionView(row: SuggestionRow): StewardSuggestionView {
  return {
    id: row.id,
    projectId: row.projectId,
    runId: row.runId,
    title: row.title,
    why: row.why,
    ask: row.ask,
    link: row.link,
    status: row.status,
    createdAt: row.createdAt
  }
}

function isListSuggestionsArgs(value: unknown): value is StewardListSuggestionsArgs {
  if (value === undefined) {
    return true
  }
  if (typeof value !== 'object' || value === null) {
    return false
  }
  return isOptionalNonBlankString((value as { projectId?: unknown }).projectId)
}

function isTargetArgs(value: unknown): value is StewardSuggestionTargetArgs {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as { projectId?: unknown; id?: unknown }
  return isNonBlankString(candidate.projectId) && isEventId(candidate.id)
}

function isClearPauseArgs(value: unknown): value is StewardClearLookAroundPauseArgs {
  return (
    typeof value === 'object' &&
    value !== null &&
    isNonBlankString((value as { projectId?: unknown }).projectId)
  )
}

/** One project's look facts, defaults filled in when the project never looked (no state row). */
function lookStatusOf(ledger: LedgerStore, projectId: string): StewardLookStatusView {
  const state = ledger.getLookState(projectId)
  return {
    projectId,
    lastLookAt: state?.lastLookAt ?? null,
    failureStreak: state?.failureStreak ?? 0,
    pausedAt: state?.pausedAt ?? null,
    pausedReason: state?.pausedReason ?? null
  }
}

export function registerStewardLookHandlers(): void {
  ipcMain.handle(
    'steward:listSuggestions',
    (_event, args?: StewardListSuggestionsArgs): StewardListSuggestionsResult => {
      if (!isListSuggestionsArgs(args)) {
        return INVALID_INPUT
      }
      return withLedger((ledger) => {
        const rows =
          args?.projectId === undefined
            ? ledger.listProjects().flatMap((project) => ledger.listSuggestions(project.id))
            : ledger.listSuggestions(args.projectId)
        // Newest first, the order one project's list already uses; across projects the same rule.
        const sorted = rows.toSorted(
          (left, right) => right.createdAt - left.createdAt || right.id - left.id
        )
        return { suggestions: sorted.map(toSuggestionView) }
      })
    }
  )

  ipcMain.handle(
    'steward:dismissSuggestion',
    (_event, args?: StewardSuggestionTargetArgs): StewardWriteResult => {
      if (!isTargetArgs(args)) {
        return INVALID_INPUT
      }
      return withLedger((ledger) => {
        if (!ledger.dismissSuggestion(args.projectId, args.id, Date.now())) {
          return SUGGESTION_NOT_FOUND
        }
        return { ok: true as const }
      })
    }
  )

  ipcMain.handle(
    'steward:startSuggestion',
    (_event, args?: StewardSuggestionTargetArgs): StewardStartSuggestionResult => {
      if (!isTargetArgs(args)) {
        return INVALID_INPUT
      }
      return withLedger((ledger) => {
        const ask = ledger.markSuggestionStarted(args.projectId, args.id, Date.now())
        return ask === null ? SUGGESTION_NOT_FOUND : { goal: ask }
      })
    }
  )

  ipcMain.handle('steward:lookStatus', (): StewardLookStatusResult =>
    withLedger((ledger) => ({
      statuses: ledger.listProjects().map((project) => lookStatusOf(ledger, project.id))
    }))
  )

  ipcMain.handle(
    'steward:clearLookAroundPause',
    (_event, args?: StewardClearLookAroundPauseArgs): StewardWriteResult => {
      if (!isClearPauseArgs(args)) {
        return INVALID_INPUT
      }
      return withLedger((ledger) => {
        if (ledger.getProject(args.projectId) === null) {
          return PROJECT_NOT_FOUND
        }
        ledger.clearLookPause(args.projectId, Date.now())
        return { ok: true as const }
      })
    }
  )
}

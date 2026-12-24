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
  StewardDismissSuggestionArgs,
  StewardListDismissedSuggestionsArgs,
  StewardListDismissedSuggestionsResult,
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

/** How many dismissed rows the pane may read back (M5 §4.10): the recent reasons, not an archive. */
const DISMISSED_LIST_LIMIT = 10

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
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
    resolutionNote: row.resolutionNote
  }
}

function isListSuggestionsArgs(value: unknown): value is StewardListSuggestionsArgs {
  if (value === undefined) {
    return true
  }
  if (typeof value !== 'object' || value === null) {
    return false
  }
  return !('projectId' in value) || isOptionalNonBlankString(value.projectId)
}

function isTargetArgs(value: unknown): value is StewardSuggestionTargetArgs {
  if (typeof value !== 'object' || value === null || !('projectId' in value) || !('id' in value)) {
    return false
  }
  return isNonBlankString(value.projectId) && isEventId(value.id)
}

/**
 * Dismissal is the target shape plus one optional string (§4.10). Only the shape is checked here:
 * the note's length is the store's single verdict, and a second copy of that rule at this edge would
 * let the two drift — the CLI handler `steward-suggest.ts` follows the same split.
 */
function isDismissArgs(value: unknown): value is StewardDismissSuggestionArgs {
  if (!isTargetArgs(value)) {
    return false
  }
  // A structured-cloned `note: undefined` keeps its key; the `?:` type says it is the same as
  // leaving the key out, so the guard must read it the same way (review R1-P3).
  return !('note' in value) || value.note === undefined || typeof value.note === 'string'
}

function isClearPauseArgs(value: unknown): value is StewardClearLookAroundPauseArgs {
  return (
    typeof value === 'object' &&
    value !== null &&
    'projectId' in value &&
    isNonBlankString(value.projectId)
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
    (_event, args?: StewardDismissSuggestionArgs): StewardWriteResult => {
      if (!isDismissArgs(args)) {
        return INVALID_INPUT
      }
      return withLedger((ledger) => {
        const answer = ledger.dismissSuggestion(
          args.projectId,
          args.id,
          Date.now(),
          args.note ?? ''
        )
        if (answer.dismissed) {
          return { ok: true as const }
        }
        // A refused note says the person's words were the problem; a stale row says the row was not
        // open. Collapsing the first into the second would leave them staring at the card, unable to
        // tell why. (M5 §4.10.)
        return answer.reason === 'note-too-long' ? INVALID_INPUT : SUGGESTION_NOT_FOUND
      })
    }
  )

  ipcMain.handle(
    'steward:listDismissedSuggestions',
    (_event, args?: StewardListDismissedSuggestionsArgs): StewardListDismissedSuggestionsResult => {
      // Same argument shape as the open list; the predicate reads structurally on purpose.
      if (!isListSuggestionsArgs(args)) {
        return INVALID_INPUT
      }
      return withLedger((ledger) => {
        const rows =
          args?.projectId === undefined
            ? ledger
                .listProjects()
                .flatMap((project) =>
                  ledger.listDismissedSuggestions(project.id, DISMISSED_LIST_LIMIT)
                )
            : ledger.listDismissedSuggestions(args.projectId, DISMISSED_LIST_LIMIT)
        // Newest dismissal first; the merged cross-project answer keeps the window at ten rows.
        const sorted = rows.toSorted(
          (left, right) => (right.resolvedAt ?? 0) - (left.resolvedAt ?? 0) || right.id - left.id
        )
        return { suggestions: sorted.slice(0, DISMISSED_LIST_LIMIT).map(toSuggestionView) }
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

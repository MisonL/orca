import { getLedger } from '../steward/ledger/ledger-singleton'
import type { LedgerStore } from '../steward/ledger/store'
import type { StewardError, StewardProjectEventKind } from '../../shared/steward-view-types'

/**
 * The pieces every steward IPC handler shares (M2 and M3): the refusals and the one read wrapper.
 * Kept apart from `steward.ts` so the M3 channels can live in their own module without importing the
 * M2 registrar back, and so both files answer "ledger closed" and "invalid input" with one code.
 */

export const LEDGER_UNAVAILABLE: StewardError = { error: { code: 'steward_ledger_unavailable' } }
export const LEDGER_UNREADABLE: StewardError = { error: { code: 'steward_ledger_unreadable' } }
export const INVALID_INPUT: StewardError = { error: { code: 'steward_invalid_input' } }
export const PROJECT_NOT_FOUND: StewardError = { error: { code: 'steward_project_not_found' } }

/**
 * Run every request against the live ledger. A missing ledger is its own answer — the renderer must
 * be able to tell "the ledger is not open yet" from "the query failed" — and a store failure becomes
 * a code instead of an exception, because a thrown handler would arrive at the renderer as an opaque
 * "Error invoking remote method".
 */
export function withLedger<T>(read: (ledger: LedgerStore) => T): T | StewardError {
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

export function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isEventId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

export function isOptionalLimit(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0)
}

export function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean'
}

export function isOptionalNonBlankString(value: unknown): value is string | undefined {
  return value === undefined || isNonBlankString(value)
}

export function isOptionalPositiveInteger(value: unknown): value is number | undefined {
  return value === undefined || isEventId(value)
}

export function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

/**
 * The project-event payload as the renderer may see it (review 11A S3). M2's three kinds are
 * non-sensitive by construction and pass through; the six M3 cards carry the plan (goal + acceptance
 * criteria, both recorded prompt text) and are cut down to their `detail`. An unknown kind is
 * treated like M3: the next kind added here gets the safe default, not the leaky one.
 */
const PASSTHROUGH_PROJECT_EVENT_KINDS: ReadonlySet<StewardProjectEventKind> =
  new Set<StewardProjectEventKind>(['note', 'permission-changed', 'launch-failed'])

export function projectEventPayloadForIpc(kind: StewardProjectEventKind, payload: string): string {
  if (PASSTHROUGH_PROJECT_EVENT_KINDS.has(kind)) {
    return payload
  }
  let detail = ''
  try {
    const parsed: unknown = JSON.parse(payload)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const value = (parsed as { detail?: unknown }).detail
      if (typeof value === 'string') {
        detail = value
      }
    }
  } catch {
    // A payload nobody can parse still has no text worth crossing IPC: the card says nothing.
  }
  return JSON.stringify({ detail })
}

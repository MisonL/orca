import type { LedgerReader } from '../steward/ledger/store'
import type { StewardEvent } from '../steward/ledger/types'
import type { StewardRunExit } from '../../shared/steward-view-types'
import type { TerminalExitCause } from '../../shared/terminal/pty/lifecycle/terminal-exit-cause'

/** How many of a run's newest events the exit projection reads; same cap the detail view asks for. */
export const RECENT_EVENT_LIMIT = 20

/**
 * The run's exit projection, read from its newest events. Costs one indexed query per run. Takes the
 * read half of the ledger: the view, the CLI and the boot sweep all only read runs, never writes.
 */
export function runExit(ledger: LedgerReader, runId: string): StewardRunExit | null {
  return exitFromEvents(ledger.listEvents(runId, RECENT_EVENT_LIMIT))
}

/**
 * Project a run's end from its events: the newest `finished`/`failed` event whose payload is a
 * `pty-exit` record. Only `{ code, cause }` leaves this function — the raw payload also carries the
 * pty id and incarnation id, and never crosses IPC.
 */
export function exitFromEvents(events: readonly StewardEvent[]): StewardRunExit | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.kind !== 'finished' && event.kind !== 'failed') {
      continue
    }
    const exit = parsePtyExit(event.payload)
    if (exit !== null) {
      return exit
    }
  }
  return null
}

function parsePtyExit(payload: string): StewardRunExit | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.source !== 'pty-exit' || typeof parsed.code !== 'number') {
    return null
  }
  const cause = parsed.cause
  return isTerminalExitCause(cause) ? { code: parsed.code, cause } : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const EXIT_UNKNOWN_REASONS = new Set([
  'stop_unverified',
  'host_status_unavailable',
  'cause_unreported'
])

function isTerminalExitCause(value: unknown): value is TerminalExitCause {
  if (!isRecord(value)) {
    return false
  }
  switch (value.kind) {
    case 'operator_close':
      return true
    case 'signaled':
      return typeof value.signal === 'number'
    case 'exited':
      return typeof value.exitCode === 'number'
    case 'unknown':
      return typeof value.reason === 'string' && EXIT_UNKNOWN_REASONS.has(value.reason)
    default:
      return false
  }
}

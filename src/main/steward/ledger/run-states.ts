import type { RunState } from './types'

/**
 * The states a run can still be recovered from. Kept as both a set (TS-side decisions) and a SQL
 * literal (query-side dedupe) so the two can never drift apart.
 */
export const IN_FLIGHT_RUN_STATES: ReadonlySet<RunState> = new Set([
  'launching',
  'running',
  'recovering'
])

export const IN_FLIGHT_RUN_STATES_SQL = "('launching', 'running', 'recovering')"

/**
 * States that end a run. Nothing may leave them: `needs-human` waits for a person, and the others
 * have already recorded how they ended.
 */
export const TERMINAL_RUN_STATES: ReadonlySet<RunState> = new Set([
  'finished',
  'failed',
  'needs-human',
  'archived'
])

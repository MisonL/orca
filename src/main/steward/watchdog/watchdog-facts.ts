import type { LedgerStore } from '../ledger/store'
import type { StewardRun } from '../ledger/types'

/**
 * What an ended run's process proved (M4 C-M4-22). The watchdog kills a run and the exit observer
 * then sees the PTY die, which looks exactly like a clean agent exit — so "did a watchdog end this
 * run?" has to be read from the ledger's own record, not guessed from the exit code.
 */

/**
 * The reasons a run's termination can record: the two watchdogs (idle too long, alive but making no
 * progress), and the look pass's own awake cap (M5 §4.5).
 */
export type WatchdogReason = 'silent' | 'no-progress' | 'look-timeout'

/**
 * The reason a `watchdog-terminated` payload names, when the payload is one. A payload that does not
 * parse is still a termination — `silent` is the watchdog every run has.
 */
export function reasonOfWatchdogPayload(payload: string): WatchdogReason {
  try {
    const reason = (JSON.parse(payload) as { reason?: unknown }).reason
    return reason === 'silent' || reason === 'no-progress' || reason === 'look-timeout'
      ? reason
      : 'silent'
  } catch {
    return 'silent'
  }
}

/** The newest `watchdog-terminated` a run carries, or null when no watchdog ended it. */
export function watchdogOf(store: LedgerStore, runId: string): WatchdogReason | null {
  const events = store.listEvents(runId).filter((event) => event.kind === 'watchdog-terminated')
  const last = events.at(-1)
  return last === undefined ? null : reasonOfWatchdogPayload(last.payload)
}

/**
 * The terminal state an exit settles, given what the ledger already knows ended the run. A watchdog
 * kill exits 0 on some hosts and 137 on others — the signal is not the fact; the ledger's own record
 * is, and a killed run is never `finished`.
 */
export function settledStateFor(
  store: LedgerStore,
  run: Pick<StewardRun, 'id'>,
  stateFromExit: 'finished' | 'failed'
): 'finished' | 'failed' {
  return watchdogOf(store, run.id) === null ? stateFromExit : 'failed'
}

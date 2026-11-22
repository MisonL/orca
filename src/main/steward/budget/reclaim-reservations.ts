import type { LedgerStore } from '../ledger/store'
import { RESERVATION_HEARTBEAT_MS } from './settle-cost'

/**
 * The boot sweep for budget reservations whose owner died (M4 §9). A process that crashes between
 * claiming and settling leaves a row the heartbeat stops refreshing; after three periods it is an
 * orphan, and the sweep closes it — **at the cost its run recorded, or at its reserved amount
 * when nothing priced it** — counted as spent either way, never released.
 *
 * Runs before the router starts wiring anything, for the same reason the origin-claim sweep does: the
 * first judgement of this boot must already see the day as it really is, or it spends money a dead
 * process's orphan is still holding.
 *
 * Design §9 asks for a `budget-reservation-reclaimed` audit event beside the money. It is recorded
 * here rather than in the store method so the sweep stays one statement over one table; a failure to
 * write the audit line must not un-reclaim money (the row is already settled, which is the
 * load-bearing half), and the next boot's sweep is what retries nothing — hence the log line too.
 */
export function reclaimDeadReservations(
  store: LedgerStore,
  now: number,
  heartbeatPeriodMs: number = RESERVATION_HEARTBEAT_MS
): number {
  const reclaimed = store.reclaimOrphanReservations(now, heartbeatPeriodMs)
  for (const row of reclaimed) {
    try {
      store.appendProjectEvent(
        row.projectId,
        'budget-reservation-reclaimed',
        JSON.stringify({
          runId: row.runId,
          scope: row.scope,
          dayKey: row.dayKey,
          estimatedUsd: row.estimatedUsd,
          at: now
        }),
        now
      )
    } catch (error) {
      // The money is settled already; losing the audit line is the lesser failure, and saying so in
      // the log is the only other place a person can find it.
      console.error(
        `[steward] reclaimed reservation of run ${row.runId} but could not record the audit event:`,
        error
      )
    }
  }
  return reclaimed.length
}

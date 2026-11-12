import type { LedgerStore } from '../ledger/store'
import { STALL_MINUTES } from './rules'

/**
 * The silent half of the stall card (design §2.4): a run that has had no event for two hours is
 * written as one project event per task, and the next tick lets the runner decide what to offer a
 * person. Nothing here writes a run's state — a stall is a question, not a verdict, and the run may
 * still be alive.
 */

export type StallScanInput = {
  store: LedgerStore
  now: number
}

/**
 * One pass over the open runs; returns how many stalled events it newly wrote.
 *
 * A run that already has a `report` event is not stalled: the worker said what it did and the
 * router judges that when the run ends, however long the agent then idles. The dedupe key is per
 * task, so a task that stalls across two attempts asks its one question once.
 *
 * The boundary is inclusive: a run silent for exactly `STALL_MINUTES` has stalled. The card carries
 * the injected `now`, not the wall clock, so a replayed scan writes the same row.
 */
export function startStallScan(input: StallScanInput): number {
  const cutoff = input.now - STALL_MINUTES * 60_000
  let written = 0
  for (const run of input.store.listRuns({ onlyOpen: true })) {
    // Two cheap questions per run, not its whole history: this runs every minute for every open
    // run, and a long-lived run's event log is not something to read to answer either of them.
    if (input.store.hasRunEvent(run.id, 'report')) {
      continue
    }
    const lastAt = input.store.listEvents(run.id, 1).at(-1)?.at ?? run.startedAt
    if (lastAt > cutoff) {
      continue
    }
    const minutes = Math.floor((input.now - lastAt) / 60_000)
    const wrote = input.store.appendProjectEventOnce({
      projectId: run.projectId,
      kind: 'stalled',
      dedupeKey: `stall:${run.taskId}`,
      payload: JSON.stringify({ detail: `No event for ${String(minutes)} minutes.` }),
      runId: run.id,
      taskId: run.taskId,
      at: input.now
    })
    if (wrote) {
      written += 1
    }
  }
  return written
}

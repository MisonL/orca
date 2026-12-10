/**
 * The look's stop verdicts, said out loud (M5 §4.5/§4.8): the note that explains a timeout and the
 * system health card that asks a person when the stop never concludes. Split from the pass for its
 * line budget; the pass is the only caller.
 */
import { emitStewardChanged } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { watchdogCardKey } from '../watchdog/watchdog-scan'

/** How long one look may stay awake before the pass stops it (§4.5). */
export const LOOK_AWAKE_CAP_MINUTES = 10

/**
 * How long past the cap a stop may keep failing to conclude before the pass says so. A refusal is
 * transient by contract (the next minute retries); ten minutes of refusals — the same window the
 * stalled-claim report uses — means the stop is not coming back.
 */
export const LOOK_STOP_STALLED_MARGIN_MINUTES = 10

/** The note the look pass records when its own cap stopped the run (M5 §4.5, §4.8's override). */
export function lookTimeoutNote(run: StewardRunSummary): {
  kind: 'note'
  taskId: string
  dedupeKey: string
  payload: string
} {
  return {
    kind: 'note',
    taskId: run.taskId,
    dedupeKey: watchdogCardKey('look-timeout', run.id),
    payload: JSON.stringify({ reason: 'look-timeout', runId: run.id })
  }
}

/** Whether the run has been awake past the cap plus the stall margin — the system-card trigger. */
export function pastStallMargin(
  input: { awakeSince: (wall: number) => number },
  run: Pick<StewardRunSummary, 'startedAt'>
): boolean {
  return (
    input.awakeSince(run.startedAt) >
    (LOOK_AWAKE_CAP_MINUTES + LOOK_STOP_STALLED_MARGIN_MINUTES) * 60_000
  )
}

/**
 * The card that says a look's stop did not conclude even after the margin (§4.8's system-card
 * class): one per run however many passes keep retrying, and whichever way the stop failed — the
 * note explains the timeout (F1), this asks a person, because nothing in the pass ever will.
 */
export function reportStalledStop(store: LedgerStore, run: StewardRunSummary, now: number): void {
  const wrote = store.appendProjectEventOnce({
    projectId: run.projectId,
    kind: 'stalled',
    dedupeKey: `look-stop-refused:${run.id}`,
    payload: JSON.stringify({
      detail: `the look has been past its ${String(LOOK_AWAKE_CAP_MINUTES)}-minute awake cap and every stop attempt failed to conclude`,
      reason: 'look-timeout',
      runId: run.id
    }),
    runId: run.id,
    taskId: run.taskId,
    at: now
  })
  if (wrote) {
    emitStewardChanged('decision', run.projectId)
  }
}

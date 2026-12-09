import { isLookRun } from '../look/look-identity'
import { emitStewardChanged } from '../ledger/change-notifier'
import { runPlate } from './run-silence'
import {
  SILENT_ALERT_MINUTES,
  STALL_STOP_DELAY_MINUTES,
  act,
  judgeable,
  silenceOf
} from './watchdog-scan'
import type { WatchdogScanInput } from './watchdog-scan'
import { watchdogOf } from './watchdog-facts'

/**
 * The stall watchdog (design §8.1, C-M4-22): a run with no event for N minutes gets an alert, and one
 * with no event for N+M gets stopped. The two stages are one comparison against the same timestamp —
 * no "already alerted" marker, because a per-run marker written once could never fire twice and a
 * per-task one is wrong for a task's second attempt (C-M4-22's own argument).
 *
 * A run that already recorded a `report` is never stopped: the worker said what it did, and how long
 * the agent then idles is the router's problem at the exit.
 */
export async function startWatchdogScan(input: WatchdogScanInput): Promise<string[]> {
  const alert = input.silentMinutes ?? SILENT_ALERT_MINUTES
  const kill = alert + (input.alertMinutes ?? STALL_STOP_DELAY_MINUTES)
  const killed: string[] = []
  for (const run of input.store.listRuns({ onlyOpen: true })) {
    // A look owes nobody an answer (M5 §4.8): no alert, no kill — the day slot is bounded by the
    // look pass's awake cap, not by a watchdog card a person would have to answer.
    if (isLookRun(input.store, run.id)) {
      continue
    }
    if (!judgeable(input.store, run.id)) {
      continue
    }
    if (watchdogOf(input.store, run.id) !== null) {
      // An exit is already on its way for this run: asking again would close the terminal of a
      // process that is leaving, every minute until it does (design §8.1: 不重杀).
      continue
    }
    const plate = runPlate(input.store, run)
    // Awake milliseconds of silence (M4 §8.1 ruling): a laptop that slept through the evening must
    // not turn its own sleep into the run's silence. The card's `at` below stays wall time.
    if (silenceOf(input, plate) >= kill * 60_000) {
      const outcome = await act(input, run, 'silent', silentDetail(kill))
      if (outcome.kind === 'settled-failed') {
        killed.push(run.id)
      }
      continue
    }
    if (silenceOf(input, plate) >= alert * 60_000) {
      // The alert is the same card M3's stall scan wrote, so the view and its "stop" action need no
      // change; what is new is that silence now has a deadline behind it.
      const wrote = input.store.appendProjectEventOnce({
        projectId: run.projectId,
        kind: 'stalled',
        dedupeKey: `stall:${run.id}`,
        payload: JSON.stringify({
          detail: `${silentDetail(alert)} It is stopped after ${String(kill)} minutes of silence.`
        }),
        runId: run.id,
        taskId: run.taskId,
        at: input.now
      })
      if (wrote) {
        // Same rule as the progress alert: the card is the only thing this pass writes for a run.
        emitStewardChanged('decision', run.projectId)
      }
    }
  }
  return killed
}

/** The one sentence both stages quote, so the alert and the kill say the same thing. */
export function silentDetail(minutes: number): string {
  return `The run recorded nothing for ${String(minutes)} minutes.`
}

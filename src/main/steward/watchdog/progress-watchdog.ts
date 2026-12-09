import { isLookRun } from '../look/look-identity'
import { emitStewardChanged } from '../ledger/change-notifier'
import { notProgressing, recentCommands } from './progress-streak'
import { runPlate } from './run-silence'
import { PROGRESS_STOP_DELAY_MINUTES, act, judgeable, silenceOf } from './watchdog-scan'
import type { WatchdogScanInput } from './watchdog-scan'
import { watchdogOf } from './watchdog-facts'

/**
 * The progress watchdog (design §8.1, C-M4-20): a run that keeps running commands and keeps failing
 * them is not quiet, so the stall watchdog never sees it — it would burn its attempt learning nothing.
 *
 * Stage one is an alert with no kill. Stage two — L minutes later, with nothing new — stops it through
 * the same C-M4-22 path. Judged on the run's own trailing command streak, never on another run of the
 * same task, and never on anything but the events the ledger really holds.
 */

/** The progress alert's card key: one per run, and it is not the stall alert. */
export function progressCardKey(runId: string): string {
  return `progress-stalled:${runId}`
}

/** The runs a pass stopped (only the ones whose kill the host proved). */
export async function startProgressScan(input: WatchdogScanInput): Promise<string[]> {
  const delay = input.progressMinutes ?? PROGRESS_STOP_DELAY_MINUTES
  const killed: string[] = []
  for (const run of input.store.listRuns({ onlyOpen: true })) {
    // A look's failing commands are data for its classification, not a progress alert (M5 §4.8).
    if (isLookRun(input.store, run.id)) {
      continue
    }
    if (!judgeable(input.store, run.id)) {
      continue
    }
    if (watchdogOf(input.store, run.id) !== null) {
      // An exit is already on its way for this run. Ask again only once it has actually gone.
      continue
    }
    if (!notProgressing(recentCommands(input.store.listEvents(run.id)))) {
      continue
    }
    // The grace runs from the alert, not from the run's start: L is "how long after we asked a person
    // (and the worker) whether this is going anywhere", and a long run that has only just started
    // failing has not been asked anything yet.
    const alert = alertOf(input.store, run.projectId, run.id)
    if (alert === null) {
      // Stage one: the commands are failing and the watchdog is watching. No state is written and no
      // attempt is replaced — a person reads the card, and the worker may still turn it around.
      const wrote = input.store.appendProjectEventOnce({
        projectId: run.projectId,
        kind: 'progress-stalled',
        dedupeKey: progressCardKey(run.id),
        payload: JSON.stringify({
          detail: `${noProgressDetail()} It is stopped if nothing else happens for ${String(delay)} minutes.`
        }),
        runId: run.id,
        taskId: run.taskId,
        at: input.now
      })
      if (wrote) {
        // The alert is stage one's only product: nothing else here will announce it, and it exists
        // to reach someone who is not looking at the ledger.
        emitStewardChanged('decision', run.projectId)
      }
      continue
    }
    // Stage two: the alert has stood for L minutes with no new event since. A worker that kept working
    // after the alert (any event moves the plate) has answered the question by acting on it.
    const since = Math.max(alert, runPlate(input.store, run))
    // The grace after the alert is awake time too (M4 §8.1 ruling): a machine asleep for the whole
    // grace has not given the worker any of it.
    if (silenceOf(input, since) < delay * 60_000) {
      continue
    }
    const outcome = await act(input, run, 'no-progress', noProgressDetail())
    if (outcome.kind === 'settled-failed') {
      killed.push(run.id)
    }
  }
  return killed
}

/** When this run's progress alert was written, or null if it never was. */
function alertOf(
  store: WatchdogScanInput['store'],
  projectId: string,
  runId: string
): number | null {
  const card = store
    .listProjectEvents(projectId)
    .find((event) => event.kind === 'progress-stalled' && event.runId === runId)
  return card === undefined ? null : card.at
}

/** Exported for the test that asks what one decision wrote — or did not write. */
export function noProgressDetail(): string {
  return 'The run kept running commands that all failed.'
}

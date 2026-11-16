import { notProgressing, recentCommands } from './progress-streak'
import { runPlate, silentAtLeast } from './run-silence'
import { PROGRESS_STOP_DELAY_MINUTES, act, judgeable } from './watchdog-scan'
import type { WatchdogScanInput } from './watchdog-scan'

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
    if (!judgeable(input.store, run.id)) {
      continue
    }
    if (!notProgressing(recentCommands(input.store.listEvents(run.id)))) {
      continue
    }
    if (silentAtLeast(runPlate(input.store, run), input.now, delay)) {
      const outcome = await act(input, run, 'no-progress', noProgressDetail())
      if (outcome.kind === 'settled-failed') {
        killed.push(run.id)
      }
      continue
    }
    // Stage one: the commands are failing and the watchdog is watching. No state is written and no
    // attempt is replaced — a person reads the card, and the worker may still turn it around.
    input.store.appendProjectEventOnce({
      projectId: run.projectId,
      kind: 'progress-stalled',
      dedupeKey: progressCardKey(run.id),
      payload: JSON.stringify({
        detail: `${noProgressDetail()} It is stopped if nothing new arrives for ${String(delay)} minutes.`
      }),
      runId: run.id,
      taskId: run.taskId,
      at: input.now
    })
  }
  return killed
}

/** Exported for the test that asks what one decision wrote — or did not write. */
export function noProgressDetail(): string {
  return 'The run kept running commands that all failed.'
}

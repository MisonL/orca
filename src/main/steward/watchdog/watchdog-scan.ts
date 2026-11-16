import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { notProgressing, recentCommands } from './progress-streak'
import { runPlate, silentAtLeast } from './run-silence'
import { watchdogOf } from './watchdog-facts'

/**
 * The two watchdogs (M4 §6.1, C-M4-20). One is a clock, one is a counter, and both end in the same
 * write: stop the run through the runtime, then settle it through the ledger — the ledger first,
 * because a run killed with no record of why reads as the agent having decided to stop.
 *
 * Everything here is decided from the ledger and the injected clock. Nothing remembers anything
 * between passes, so a restart mid-watch loses no decision: the next pass sees the same facts.
 */

/** A run with no event for this long is silent: two hours of nothing is not a long command. */
export const SILENT_STOP_MINUTES = 120
/** A run whose last commands all failed is stopped after this much extra time to recover. */
export const NO_PROGRESS_GRACE_MINUTES = 30
/** The card written beside a watchdog kill; one per run, so a retried sweep does not ask twice. */
export function watchdogCardKey(kind: 'silent' | 'no-progress', runId: string): string {
  return `watchdog:${kind}:${runId}`
}

export type WatchdogScanInput = {
  store: LedgerStore
  now: number
  /** The runtime's stop channel; a killed run is only recorded as killed if the host took the stop. */
  stopRun(runId: string): Promise<'stopped' | 'already-ended' | 'failed'>
  silentMinutes?: number
}

/**
 * The silent half (design §2.4): every open run whose plate is older than `silentMinutes` is judged.
 * A run that already recorded a `report` is not silent — the worker said what it did, and how long
 * the agent then idles is the router's problem at the exit, not the watchdog's here.
 *
 * Returns the ids of the runs it settled as killed.
 */
export async function startWatchdogScan(input: WatchdogScanInput): Promise<string[]> {
  const minutes = input.silentMinutes ?? SILENT_STOP_MINUTES
  const killed: string[] = []
  for (const run of input.store.listRuns({ onlyOpen: true })) {
    if (input.store.hasRunEvent(run.id, 'report')) {
      continue
    }
    const plate = runPlate(input.store, run)
    if (!silentAtLeast(plate, input.now, minutes)) {
      continue
    }
    if (await stopAndSettle(input, run, 'silent', silentDetail(minutes))) {
      killed.push(run.id)
    }
  }
  return killed
}

export type ProgressScanInput = WatchdogScanInput

/**
 * The stuck half: a live run that keeps running commands and keeps failing them is not quiet, so the
 * silent watchdog never sees it — it burns the attempt and, with `MAX_ATTEMPTS`, the task's only
 * retry. Judged on the run's own trailing command streak, never on another run of the same task.
 *
 * Returns the ids of the runs it settled as killed.
 */
export async function startProgressScan(input: ProgressScanInput): Promise<string[]> {
  const grace = input.silentMinutes ?? NO_PROGRESS_GRACE_MINUTES
  const killed: string[] = []
  for (const run of input.store.listRuns({ onlyOpen: true })) {
    // A run that recorded its report has finished its work and is winding down: its last commands
    // failing is the report's business, not the watchdog's.
    if (input.store.hasRunEvent(run.id, 'report')) {
      continue
    }
    if (!notProgressing(recentCommands(input.store.listEvents(run.id)))) {
      continue
    }
    // A streak that just started gets time to break: the grace is measured from the run's plate, so a
    // worker that fails, thinks, and then succeeds is not killed for the failures it already had.
    if (!silentAtLeast(runPlate(input.store, run), input.now, grace)) {
      continue
    }
    if (await stopAndSettle(input, run, 'no-progress', noProgressDetail())) {
      killed.push(run.id)
    }
  }
  return killed
}

/**
 * Stop one run and record why. The ledger write is not conditional on the host's cooperation: a run
 * the host refuses to stop is still a run the watchdog must not let the router keep waiting on, so it
 * is settled `failed` either way — the card says `stop-unconfirmed`, which is the honest difference.
 */
async function stopAndSettle(
  input: WatchdogScanInput,
  run: StewardRunSummary,
  reason: 'silent' | 'no-progress',
  detail: string
): Promise<boolean> {
  // A run the watchdog already stopped is not stopped again: the previous pass recorded the kill and
  // the exit is on its way. Its next pass finds the same silence, so without this every minute would
  // close the same terminal and write the same card until the exit lands.
  if (watchdogOf(input.store, run.id) !== null) {
    return false
  }

  let stop: 'stopped' | 'already-ended' | 'failed'
  try {
    stop = await input.stopRun(run.id)
  } catch (error) {
    // A stop that threw is a stop that did not happen; the run is still the watchdog's to record.
    console.error(`[steward] watchdog could not stop run ${run.id}:`, error)
    stop = 'failed'
  }
  if (stop === 'already-ended') {
    // It ended on its own while this pass was deciding: the exit observer owns its ending.
    return false
  }
  input.store.terminateRunForWatchdog({
    run: { id: run.id, projectId: run.projectId },
    at: input.now,
    reason,
    detail,
    card: {
      kind: 'interrupted',
      taskId: run.taskId,
      dedupeKey: watchdogCardKey(reason, run.id),
      payload: JSON.stringify({
        detail,
        reason,
        stop,
        runId: run.id
      })
    }
  })
  return true
}

function silentDetail(minutes: number): string {
  return `The run recorded nothing for ${String(minutes)} minutes; the watchdog stopped it.`
}

function noProgressDetail(): string {
  return 'The run kept running commands that all failed; the watchdog stopped it.'
}

/**
 * The single-run decision, reachable from a test: the per-minute scan re-reads the same open run while
 * the host has not yet reported a kill, and this is the guard that stops it acting twice on one fact.
 * Exported as a named function rather than a constant so the test exercises the real one.
 */
export function stopAndSettleForTests(
  input: WatchdogScanInput,
  runId: string,
  reason: 'silent' | 'no-progress',
  detail: string
): Promise<boolean> {
  const run = input.store.getRun(runId)
  if (run === null) {
    throw new Error(`steward ledger has no run ${runId}`)
  }
  return stopAndSettle(input, run, reason, detail)
}

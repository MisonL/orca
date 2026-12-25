import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import type { ProjectEventInsert } from '../ledger/store-inputs'
import type { StewardRunSummary } from '../ledger/types'
import type { StopAdmission, StopAndSettleOutcome } from './stop-and-settle'
import { stopAndSettle } from './stop-and-settle'
import { watchdogOf } from './watchdog-facts'

/**
 * What the two watchdogs share (M4 §8.1, C-M4-20): the numbers the design names, the input they are
 * handed, and the one path from "this run is stuck" to "the ledger says why it ended". The decisions
 * themselves are in `stall-watchdog.ts` and `progress-watchdog.ts`.
 */

/** N = 120: a run with no event for two hours is stalled (the alert, not the kill). */
export const SILENT_ALERT_MINUTES = 120
/** M = 30: after the alert, a stalled run is given half an hour to come back before it is killed. */
export const STALL_STOP_DELAY_MINUTES = 30
/** L = 30: the same grace after a `progress-stalled` alert. */
export const PROGRESS_STOP_DELAY_MINUTES = 30
/** The kill window as one number ("N + M"), for callers that measure the silence itself. */
export const SILENT_STOP_MINUTES = SILENT_ALERT_MINUTES + STALL_STOP_DELAY_MINUTES
/** The progress watchdog's grace before its own stage two. */
export const NO_PROGRESS_GRACE_MINUTES = PROGRESS_STOP_DELAY_MINUTES

export type WatchdogScanInput = {
  store: LedgerStore
  now: number
  /**
   * Awake milliseconds between a wall timestamp and now (M4 §8.1 ruling): the machine's sleep is
   * subtracted, so a laptop that slept the evening is not the run's silence. Substituting an awake
   * *instant* for `now` would not do — a plate is a wall timestamp, and after the first sleep every
   * new plate sits ahead of any awake-instant reading (codex review, 2026-11-20). Events are still
   * written with the wall `now`. Absent means wall time, exactly what this build did before.
   */
  awakeSince?: (wall: number) => number
  /**
   * The runtime's stop, answering whether the host proved the process died (C-M4-22). The three-way
   * `stopRun` is accepted too, for callers written against the older shape; it can never prove a kill,
   * so it is read as "unverifiable" and the exit callback settles the run.
   */
  stopRun(runId: string): Promise<'stopped' | 'already-ended' | 'failed' | StopAdmission>
  /**
   * The router's front door, named as it is at every other scan the runtime wires (`startTick`,
   * `startTriggerScans`, `startLookScan`). A run the settlement proves dead is a run the router has to be
   * told about, because no other path will ask (M5 §4.11).
   */
  submit(trigger: RouterTrigger): Promise<unknown>
  /** The stall watchdog's N (minutes without an event). */
  silentMinutes?: number
  /** The extra time the stall watchdog still waits before killing, after the alert. */
  alertMinutes?: number
  /** The progress watchdog's L (minutes after its alert, if nothing new arrives). */
  progressMinutes?: number
}

/**
 * How long the run at `plate` has been silent, in awake milliseconds: the host's subtraction of the
 * machine's sleep when it wired one, wall time otherwise.
 */
export function silenceOf(input: WatchdogScanInput, plate: number): number {
  return input.awakeSince === undefined ? Math.max(0, input.now - plate) : input.awakeSince(plate)
}

/**
 * The card written beside a watchdog kill; one per run, so a retried sweep does not ask twice.
 *
 * Keyed by run alone, not by the reason: the two watchdogs can both find the same run in one pass
 * (a silent run whose last commands also failed), and a person needs one card saying the watchdog
 * stopped it — not two saying it for two reasons. The look's own timeout is the exception (M5 §4.5):
 * its note is the look pass's record of one cap, keyed by the reason it names.
 */
export function watchdogCardKey(
  kind: 'silent' | 'no-progress' | 'stop-unconfirmed' | 'look-timeout',
  runId: string
): string {
  return kind === 'look-timeout' ? `look-timeout:${runId}` : `watchdog:${runId}`
}

/** One run's decision, through the settlement that owns C-M4-22's four outcomes. */
export function act(
  input: WatchdogScanInput,
  run: StewardRunSummary,
  reason: 'silent' | 'no-progress' | 'look-timeout',
  detail: string,
  card?: Omit<ProjectEventInsert, 'projectId' | 'runId' | 'at'> | null,
  facts?: Readonly<Record<string, unknown>>
): Promise<StopAndSettleOutcome> {
  return stopAndSettle({
    store: input.store,
    run,
    at: input.now,
    reason,
    detail,
    cardKey: watchdogCardKey,
    reask: input.submit,
    ...(card === undefined ? {} : { card }),
    ...(facts === undefined ? {} : { facts }),
    stop: async (runId) => normaliseAdmission(await input.stopRun(runId))
  })
}

/** The old three-way answer as a stop admission: it says "closed", never "proven dead". */
function normaliseAdmission(
  answer: 'stopped' | 'already-ended' | 'failed' | StopAdmission
): StopAdmission {
  if (typeof answer === 'string') {
    return answer === 'stopped'
      ? { stopped: true, ptyKilled: false, ptyStopVerdict: 'unverifiable' }
      : { stopped: false, kind: answer }
  }
  return answer
}

/**
 * Whether this pass may act on the run at all. Design §8.1: "判据只看时间戳与状态，不读 `stalled` 卡"
 * — the criterion is the run's state and its plate, never a card and never a record of an earlier
 * kill. A run whose exit never came back is still `running`, and the ledger must keep stopping it
 * rather than wait for ever on a process nobody can see.
 */
export function judgeable(store: LedgerStore, runId: string): boolean {
  return !store.hasRunEvent(runId, 'report')
}

export { watchdogOf }

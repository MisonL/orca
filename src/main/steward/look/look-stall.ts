/**
 * The look's stop verdicts, said out loud (M5 §4.5/§4.8): the note that explains a timeout and the
 * system health card that asks a person when the stop never concludes. Split from the pass for its
 * line budget; the pass is the only caller.
 */
import { emitStewardChanged } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { watchdogCardKey } from '../watchdog/watchdog-scan'

/** How long one look may stay awake before the pass stops it (§4.5), when the profile says nothing. */
export const LOOK_AWAKE_CAP_MINUTES = 10

/** The window a profile's own cap is clamped into: no shorter than a look can be, no wilder. */
const LOOK_AWAKE_CAP_MIN_MINUTES = 5
const LOOK_AWAKE_CAP_MAX_MINUTES = 60

/**
 * The awake cap a profile asks for (M5 §4.5). A slow host — a relayed provider, a long system prompt
 * — legitimately needs more than the default ten minutes, so the block may carry `awakeCapMinutes`;
 * nonsense (a non-number, NaN, an out-of-range value) reads as the default or the nearest bound
 * instead of disarming the leash.
 */
export function lookAwakeCapMinutesOf(
  settings: { awakeCapMinutes?: number } | null | undefined
): number {
  const asked = settings?.awakeCapMinutes
  if (typeof asked !== 'number' || !Number.isFinite(asked)) {
    return LOOK_AWAKE_CAP_MINUTES
  }
  return Math.min(
    Math.max(Math.round(asked), LOOK_AWAKE_CAP_MIN_MINUTES),
    LOOK_AWAKE_CAP_MAX_MINUTES
  )
}

/**
 * The pause line in words. The timeline shows a note's `payload.text` and nothing else, so a pause
 * that only carries `{reason, streak}` reads as raw JSON to the person it is meant to inform.
 */
export function pausedNoteText(streak: number, reason: string | null | undefined): string {
  const basis = reason === null || reason === undefined || reason === '' ? '' : ` (${reason})`
  return `the look paused after ${String(streak)} consecutive failed looks${basis}`
}

/**
 * How long past the cap a stop may keep failing to conclude before the pass says so. A refusal is
 * transient by contract (the next minute retries); ten minutes of refusals — the same window the
 * stalled-claim report uses — means the stop is not coming back.
 */
export const LOOK_STOP_STALLED_MARGIN_MINUTES = 10

/**
 * Whether the ledger holds evidence that this look's model actually answered (M5 §4.5's cause): a
 * command that finished through `steward verify`, or a Bash that bypassed it — a bypass proves the
 * same thing (a model that replied) even though the run loses its evidence claim over it.
 *
 * Two known blind spots, both read as "no evidence" rather than as a dead link: a command still in
 * flight at the cap tick counts as nothing (the `command` row is written when the process exits,
 * `steward-verify.ts`), and a worker frozen at a permission prompt writes no row either (measured
 * 2026-12-14, ledger supplement 9). That is why every reader here states the *record*, never the cause.
 */
export function lookRanAnything(store: LedgerStore, runId: string): boolean {
  return store.hasRunEvent(runId, 'command') || store.hasRunEvent(runId, 'evidence-bypass')
}

/**
 * The cap's own sentence, per evidence. The silent arm names what the ledger lacks and only guesses
 * at the link: an unrelated cause (a permission prompt nobody answered) reads identical here, and
 * saying "did not answer" would send a person off to fix the wrong thing.
 */
export function lookTimeoutDetail(capMinutes: number, silent: boolean): string {
  return silent
    ? `the look recorded no completed command in ${String(capMinutes)} minutes awake; the model link may not have answered`
    : `the look was still running after ${String(capMinutes)} minutes awake`
}

/**
 * The note the look pass records when its own cap stopped the run (M5 §4.5, §4.8's override). The
 * marker is time-bound on purpose: a note is first-write-wins (its dedupe key), while the pass
 * retries a stop that did not conclude and a later command can still land — an unbounded
 * "never ran a command" row would then contradict the very ledger it reports.
 *
 * `text` is not decoration: the timeline reads a note's `payload.text` and falls back to showing the
 * raw JSON when it is missing, so a note without it is a row nobody can read (the other three note
 * writers in steward still have that gap; this one no longer does).
 */
export function lookTimeoutNote(
  run: StewardRunSummary,
  capMinutes: number,
  silent: boolean
): {
  kind: 'note'
  taskId: string
  dedupeKey: string
  payload: string
} {
  return {
    kind: 'note',
    taskId: run.taskId,
    dedupeKey: watchdogCardKey('look-timeout', run.id),
    payload: JSON.stringify({
      reason: 'look-timeout',
      runId: run.id,
      text: lookTimeoutDetail(capMinutes, silent),
      ...(silent ? { noCommandsAtStop: true } : {})
    })
  }
}

/** Whether the run has been awake past its cap plus the stall margin — the system-card trigger. */
export function pastStallMargin(
  input: { awakeSince: (wall: number) => number },
  run: Pick<StewardRunSummary, 'startedAt'>,
  capMinutes: number = LOOK_AWAKE_CAP_MINUTES
): boolean {
  return input.awakeSince(run.startedAt) > (capMinutes + LOOK_STOP_STALLED_MARGIN_MINUTES) * 60_000
}

/**
 * The card that says a look's stop did not conclude even after the margin (§4.8's system-card
 * class): one per run however many passes keep retrying, and whichever way the stop failed — the
 * note explains the timeout (F1), this asks a person, because nothing in the pass ever will.
 */
export function reportStalledStop(
  store: LedgerStore,
  run: StewardRunSummary,
  now: number,
  capMinutes: number = LOOK_AWAKE_CAP_MINUTES
): void {
  const wrote = store.appendProjectEventOnce({
    projectId: run.projectId,
    kind: 'stalled',
    dedupeKey: `look-stop-refused:${run.id}`,
    payload: JSON.stringify({
      detail: `the look has been past its ${String(capMinutes)}-minute awake cap and every stop attempt failed to conclude`,
      reason: 'look-timeout',
      runId: run.id,
      // Read at card time, not carried from the first pass: on a stop that never concludes this is
      // the only row a person gets, and the note (which normally says it) was never written.
      ...(lookRanAnything(store, run.id) ? {} : { noCommandsAtReport: true })
    }),
    runId: run.id,
    taskId: run.taskId,
    at: now
  })
  if (wrote) {
    emitStewardChanged('decision', run.projectId)
  }
}

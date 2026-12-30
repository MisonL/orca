import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { STALLED_CLAIM_MINUTES } from '../router/reconcile-unjudged'
import { readWorkerReportRead } from '../router/evidence'
import { lookRanAnything, lookTimeoutDetail, lookTimeoutNote } from './look-stall'
import type { WatchdogReason } from '../watchdog/watchdog-facts'

/** What the pass owes the stop: the reason it names, the sentence it records, and any card. */
export type LookClosure = {
  reason: WatchdogReason
  detail: string
  card: ReturnType<typeof lookTimeoutNote> | null
  facts?: Readonly<Record<string, unknown>>
}

/**
 * How many of a run's rows one check reads: the same window `router/evidence.ts` gives its own scan,
 * and bounded in the safe direction — if the newest report row is not inside the window this reports
 * "not settled" and the awake cap keeps owning the run, so a busy run is never closed on a partial read.
 */
const REPORT_EVENT_SCAN_LIMIT = 5_000

/**
 * Whether this look has said everything it has to say (M5 §4.15), and may therefore be closed without
 * waiting for its awake cap. Three things, all read from what the run *did*, not from what the prompt
 * asked it to do:
 *
 *   1. A report this run can be charged for is on disk and checks out. Reading it through `evidence.ts`
 *      is deliberate: it is the same read the settlement makes (shape, run id, no half-written JSON),
 *      and it writes the `report` event — so "the report is in" stops being a fact only the filesystem
 *      knows, which is what §4.11 called the root of the whole gap.
 *   2. It has been quiet since: the newest report row is at least one tick old. A report rewritten
 *      a moment later moves that row, so the wait restarts rather than judging a draft.
 *   3. Nothing was recorded after it. The prompt's last line tells the worker to stop writing commands
 *      once the report lands; a run that records a command (or a bypassed one, which proves the same
 *      thing: the model is still answering) after its report broke that contract, so the pass leaves it
 *      to the cap instead of closing it early and judging the run on a report it was about to replace.
 */
export function reportSettled(
  store: LedgerStore,
  run: StewardRunSummary,
  now: number,
  quietMs: number
): boolean {
  if (readWorkerReportRead(store, run).report === null) {
    return false
  }
  const events = store.listEvents(run.id, REPORT_EVENT_SCAN_LIMIT)
  const index = events.findLastIndex((event) => event.kind === 'report')
  if (index === -1) {
    return false
  }
  const report = events[index]
  if (now - report.at < quietMs) {
    return false
  }
  // Compared by position, not by timestamp: `at` is a millisecond clock, so a command written in the
  // same millisecond as the report shares its `at`, and `event.at > report.at` would read that as
  // silence. `listEvents` returns ledger order — (`at`, `id`) with an autoincrement `id` — so what came
  // after the report is exactly what follows it in this array.
  return !events
    .slice(index + 1)
    .some((event) => event.kind === 'command' || event.kind === 'evidence-bypass')
}

/**
 * Why this pass would close the run, if it closes it: the report's own quiet close first (§4.15), then
 * the awake cap (§4.5). Read the two reasons apart — a cap says the look ran out of time and owes the
 * person a note; a report that landed says it finished, which the ledger already shows.
 */
export function lookClosureOf(
  store: LedgerStore,
  run: StewardRunSummary,
  now: number,
  bounds: { capMinutes: number; quietMs: number; awakeSince: (wall: number) => number }
): LookClosure | null {
  // One run's ledger write failing must not cost the whole tick: the pass-level catch would otherwise
  // drop this project's day slot, its classifier and the expiry sweep along with it. Loud, not silent —
  // `reconcile-unjudged.ts` reports its per-run read failures the same way.
  let settled = false
  try {
    settled = reportSettled(store, run, now, bounds.quietMs)
  } catch (error: unknown) {
    console.error(`[steward] could not read the report of look run ${run.id}:`, error)
  }
  if (settled) {
    return {
      reason: 'look-report',
      detail: 'the look wrote its report and recorded nothing after it; the pass closed the run',
      card: null
    }
  }
  if (bounds.awakeSince(run.startedAt) <= bounds.capMinutes * 60_000) {
    return null
  }
  const silent = !lookRanAnything(store, run.id)
  return {
    reason: 'look-timeout',
    detail: lookTimeoutDetail(bounds.capMinutes, silent),
    card: lookTimeoutNote(run, bounds.capMinutes, silent),
    ...(silent ? { facts: { noCommandsAtStop: true } } : {})
  }
}

/**
 * The settlement barrier (M5 §4.6), split out of the pass: a finished look is not a verdict until its
 * settlement has either landed or provably stopped coming.
 *
 * Arm one, a `pending` decision younger than the stalled-claim age: the acceptance call runs up to 120s
 * after the run ends, so the row is on its way. Only a claim old enough to be dead releases it — the age
 * bound is boot's own (`STALLED_CLAIM_MINUTES`), but the anchor differs: boot measures `decision.at`
 * (how long a claim has been pending) while this measures the run's ending (how long a verdict has been
 * missing). Same constant, two meanings; changing it moves both.
 *
 * Arm two covers the stretch *before the first row exists*. The look pass creates that window itself:
 * the awake cap stops the run and the pass re-reads its snapshot after the stop, so when the run's
 * terminal write beats that read, the classifier sees a run whose `run-ended` trigger has not reached
 * `claimOf` yet (`router/runner.ts:113-125`) — arm one cannot look ahead to a row nobody wrote. Real
 * shape (12-30 run `b875b4f6`): cap due 00:30:29.336, terminal row 00:30:31.490, `evidence-passed`
 * 00:31:00.408.
 *
 * `bootAnswered` bounds the wait honestly. On a start after sleep or a crash the run is already older
 * than the age bound while its verdict is owed to boot's re-judgement sweep, which the runtime does not
 * await — so age alone would mean "not yet re-requested", not "dead", and the run would be counted
 * failed against a verdict this very start is about to write. Until that sweep answers, hold.
 */
export function settlementBarrierHolds(
  store: LedgerStore,
  run: StewardRunSummary,
  now: number,
  bootAnswered: boolean
): boolean {
  const cutoff = now - STALLED_CLAIM_MINUTES * 60_000
  if (
    store
      .listDecisions({ runId: run.id })
      .some((decision) => decision.stage === 'pending' && decision.at > cutoff)
  ) {
    return true
  }
  if (store.getOutcome(run.id) !== null) {
    return false
  }
  return !bootAnswered || (run.endedAt ?? run.startedAt) > cutoff
}

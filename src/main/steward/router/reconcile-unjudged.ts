import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { runExit } from '../../ipc/steward-run-exit'
import type { LedgerReader } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { buildRunEndedTrigger, type RunExitFacts } from '../run-lifecycle'

/**
 * The ends the exit fan-out can lose (R12-1). `observeRunExit` notifies the router and *then* closes
 * the run, deliberately and in that order, so the judgement always sees an ended row. What it cannot
 * survive is having nobody to notify — a boot before the router existed, a router already disposed —
 * or a notifier that threw: the run is closed all the same, and no later event will ever arrive to
 * ask the question again. The ledger's own doc for that loss names the boot-time sweep as the owner
 * (`run-lifecycle.ts`, `notifyRunExit`); this is that sweep.
 *
 * Nothing here is clever about "was it judged". The claim table already answers that: the trigger is
 * rebuilt with the same id the fan-out would have used, so a run that was judged settles as
 * `already-settled` and a run that was not is judged for the first time. The one thing this function
 * must get exactly right is the id, which is why it goes through `buildRunEndedTrigger` instead of
 * inventing one.
 *
 * Deliberately out of scope:
 * - `running` (or `launching`/`recovering`) runs whose process is gone: that is M1's boot liveness
 *   probe, which resumes a dead session or hands a missing workspace to a person. Judging them here
 *   would double-book the same fact.
 * - `needs-human`: terminal with a card waiting, and a person is the only thing that decides it.
 * - `archived`: the ledger states nothing may leave it.
 */

/** The one thing the sweep asks of a router: submit a trigger. */
export type ReconcileRouter = Pick<{ submit(trigger: RouterTrigger): Promise<unknown> }, 'submit'>

export type ReconcileUnjudgedInput = {
  /** Read-only: the sweep only reads runs and their events, and only the router writes. */
  store: LedgerReader
  router: ReconcileRouter
  /** Where one run's failure is logged; the default is the console (tests capture it there). */
  reportFailure?: (message: string, error: unknown) => void
}

/** What one boot's sweep did, for the caller's log line and for tests. */
export type ReconcileUnjudgedSummary = {
  /** Triggers handed to the router, including ones that answered `already-settled` or threw. */
  submitted: number
  /**
   * Ended runs the sweep could not put a question to: no provable exit fact in their events, or an
   * event read that failed. Both stay ended-unjudged, exactly as they were before the sweep.
   */
  skipped: number
}

/** The states whose process is proven ended, i.e. the only ones a `run-ended` trigger describes. */
const ENDED_RUN_STATES = new Set<StewardRunSummary['state']>(['finished', 'failed'])

/**
 * Redeliver the `run-ended` trigger for every run that ended with a provable exit but has no live
 * judgement behind it. Submissions are awaited one at a time, in ledger order: the router serializes
 * anyway, and a boot that streams them would only build a longer queue.
 *
 * Never throws for a single run: one unreadable run or one refused submission must not rob the
 * remaining runs of their judgement, and a boot must not die over bookkeeping. The caller gets the
 * count and one log line per failure.
 */
export async function reconcileUnjudgedRuns(
  input: ReconcileUnjudgedInput
): Promise<ReconcileUnjudgedSummary> {
  const { store, router } = input
  const reportFailure =
    input.reportFailure ??
    ((message: string, error: unknown): void => {
      console.error(message, error)
    })
  const summary: ReconcileUnjudgedSummary = { submitted: 0, skipped: 0 }

  for (const run of store.listRuns()) {
    if (!ENDED_RUN_STATES.has(run.state)) {
      continue
    }
    let exit: ReturnType<typeof runExit>
    try {
      // One indexed read of the run's newest events; the ledger's own exit projection, so the sweep
      // and the view can never disagree about what ended a run.
      exit = runExit(store, run.id)
    } catch (error) {
      summary.skipped += 1
      reportFailure(`[steward] could not read the exit of ended run ${run.id}:`, error)
      continue
    }
    if (exit === null) {
      // Ended without a process fact: a recovery that gave up, or an end older than exit reporting.
      // No trigger exists for it — guessing one would spend a permanent claim on a guess.
      summary.skipped += 1
      continue
    }
    // `runExit` keeps `{ code, cause }` and nothing else; the fan-out's own facts also name the
    // session, which is the run's recorded pty — the same value the live path passes through.
    const facts: RunExitFacts = { id: run.ptyId, code: exit.code, cause: exit.cause }
    summary.submitted += 1
    try {
      await router.submit(buildRunEndedTrigger(run, facts))
    } catch (error) {
      reportFailure(`[steward] boot reconciliation of ended run ${run.id} failed:`, error)
    }
  }

  return summary
}

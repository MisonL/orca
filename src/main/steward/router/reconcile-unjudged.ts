import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { runExit } from '../../ipc/steward-run-exit'
import { emitStewardChanged } from '../ledger/change-notifier'
import type { LedgerReader, LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { buildRunEndedTrigger, type RunExitFacts } from '../run-lifecycle'
import { stalledClaimKey } from '../stalled-claim-key'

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
   * Ended runs the sweep did not re-ask: no provable exit fact in their events, a read that failed, a
   * run that is not the router's own dispatch (no task row, or no `started` event naming a router
   * dispatch decision), or a run past the per-boot batch (`deferred`). All stay exactly as they were
   * before the sweep.
   */
  skipped: number
  /** Runs that qualified but wait for the next start because this one reached its batch. */
  deferred: number
}

/** The states whose process is proven ended, i.e. the only ones a `run-ended` trigger describes. */
const ENDED_RUN_STATES = new Set<StewardRunSummary['state']>(['finished', 'failed'])

/**
 * How many runs one boot re-asks. The sweep has no lower bound — it answers "was this judged" for
 * the whole ledger — so the first start after an upgrade meets every run ever recorded here. Fifty
 * a start drains that backlog over a few starts instead of writing every card in one boot.
 */
export const RECONCILE_BATCH = 50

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
  const summary: ReconcileUnjudgedSummary = { submitted: 0, skipped: 0, deferred: 0 }

  // Why the router's own dispatches only: a session started by hand was never judged, so a
  // `run-ended` question about it can only leave a card behind — one per historical run, on the
  // first start. "The router's" is two facts, both required: the run's task row is still in the
  // tasks table, and a dispatch started it — its `started` event names a decision, and that decision
  // records the dispatch (`findRouterDispatchRun`). A hand run has neither, even when its task
  // carries a readable plan.
  const taskIds = new Set(store.listTasks().map((task) => task.id))
  for (const run of store.listRuns()) {
    if (!ENDED_RUN_STATES.has(run.state)) {
      continue
    }
    if (!taskIds.has(run.taskId)) {
      summary.skipped += 1
      continue
    }
    try {
      if (store.findRouterDispatchRun(run.id) === null) {
        summary.skipped += 1
        continue
      }
    } catch (error) {
      summary.skipped += 1
      reportFailure(`[steward] could not read how ended run ${run.id} started:`, error)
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
    if (summary.submitted >= RECONCILE_BATCH) {
      // Past this boot's batch: the run stays ended-unjudged exactly as it was, and the next start
      // meets it again. The caller logs the count so the backlog is visible instead of silent.
      summary.deferred += 1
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

/**
 * How long a claim may stay `pending` before boot calls it stuck. A judgement is a handful of ledger
 * reads and one model call, so ten minutes is far past any healthy one; the ones that linger are a
 * process that died between the claim and the action (`submitMessage`'s own window). The card is the
 * whole answer: a message trigger is never redelivered — its id is minted per submission — so a
 * claim left by a crash is shown to a person, never replayed.
 */
export const STALLED_CLAIM_MINUTES = 10

/** The write half of the stalled-claim report: a project card, and nothing else. */
export type StalledClaimStore = Pick<LedgerStore, 'listDecisions' | 'appendProjectEventOnce'>

export type StalledClaimReport = {
  /** Stuck claims that now own a card. */
  reported: number
  /** Stuck claims whose card already existed: one card per claim, however many boots see it. */
  alreadyReported: number
}

/**
 * Say out loud that a claim was claimed and never settled — a person should see it, not just a log
 * line. The claim is deliberately **not** replayed: replaying needs the trigger persisted, which the
 * ledger does not hold, and inventing one would judge something nobody asked for.
 *
 * The card is one per decision (`stalled-claim:<id>`), so each boot after the first is a no-op.
 */
export function reportStalledClaims(input: {
  store: StalledClaimStore
  now: number
}): StalledClaimReport {
  const cutoff = input.now - STALLED_CLAIM_MINUTES * 60_000
  const report: StalledClaimReport = { reported: 0, alreadyReported: 0 }
  for (const decision of input.store.listDecisions()) {
    if (decision.stage !== 'pending' || decision.at > cutoff) {
      continue
    }
    const wrote = input.store.appendProjectEventOnce({
      projectId: decision.projectId,
      kind: 'router-error',
      dedupeKey: stalledClaimKey(decision.id),
      payload: JSON.stringify({
        detail: `A judgement was claimed ${String(
          Math.floor((input.now - decision.at) / 60_000)
        )} minutes ago and never finished`
      }),
      runId: decision.runId,
      taskId: decision.taskId,
      at: input.now
    })
    if (wrote) {
      report.reported += 1
      emitStewardChanged('project', decision.projectId)
    } else {
      report.alreadyReported += 1
    }
  }
  if (report.reported > 0) {
    console.error(
      `[steward] ${String(report.reported)} stewardship claim(s) were never settled; each is shown as a card and none is replayed`
    )
  }
  return report
}

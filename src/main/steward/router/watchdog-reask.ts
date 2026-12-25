import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { runExit } from '../../ipc/steward-run-exit'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'

/**
 * Re-ask the judgement for a run the watchdog proved dead (M5 §4.11).
 *
 * The ledger has exactly two ways to end a run: the exit observer, and a settlement that acted on a
 * proven kill. Only the first one also wakes the router, so a run ended by the second is judged only
 * if the host happens to send an exit afterwards — and on the test box it often does not: a look whose
 * report was on disk by 00:03 was killed at 00:05 and never appears in `steward_run_outcomes` at all.
 * The boot sweep cannot cover it either, because it asks `runExit` for a process fact the kill never
 * wrote. This module closes that gap at the moment the kill is settled.
 *
 * What it does NOT do is invent a process fact. The trigger names `watchdog-terminated`, a cause the
 * rules already accept (`provesTheExit`, added for C-M4-22's local-PTY fallback) and which says exactly
 * what the ledger knows: this steward ended that run, and no exit status was ever reported.
 */

/** The cause this re-ask carries: the ledger's own record of who ended the run. */
export const WATCHDOG_REASK_CAUSE = 'watchdog-terminated'

/** Installed by the router runtime, cleared on dispose; null means nobody can answer the question. */
let reaskSubmit: ((trigger: RouterTrigger) => Promise<unknown>) | null = null

/**
 * Install (or clear) the router handle the settlement uses to re-ask. Same identity-scoped shape as
 * `setRunExitNotifier`: the runtime that installs is the one that clears, so a newer router's handle is
 * never wiped by an older one being disposed.
 */
export function setWatchdogReaskSubmit(
  submit: ((trigger: RouterTrigger) => Promise<unknown>) | null
): void {
  reaskSubmit = submit
}

/** The question, in the trigger shape `buildRunEndedTrigger` uses for a real exit. */
export function watchdogReaskTrigger(
  run: Pick<StewardRunSummary, 'id' | 'ptyId' | 'projectId'>
): RouterTrigger {
  return {
    kind: 'run-ended',
    // Stable per run: a retried sweep or a second boot asks the same question, and the claim table
    // answers `already-settled` instead of spending a second judgement on it.
    id: ['run', run.id, run.ptyId, WATCHDOG_REASK_CAUSE].join(':'),
    // Required, never defaulted: a trigger without a project is judged against an empty one, and the
    // claim it writes is permanent.
    projectId: run.projectId,
    runId: run.id,
    cause: WATCHDOG_REASK_CAUSE,
    // Nothing reported a status, so nothing claims one.
    exitCode: null
  }
}

/**
 * Ask the router to judge a run the watchdog just ended, unless the host already told us how it died.
 *
 * The `runExit` gate is what keeps this from double-judging: a run whose exit the observer saw was
 * notified while it was still open, and that is the live path's question to answer. Reading it costs
 * one indexed query, on a path that runs once per kill.
 *
 * Never throws and never fails silently: a missing router, an unreadable exit projection or a refused
 * submission each say so on the log, because the failure mode this exists to prevent is a run nobody
 * ever asked about.
 */
export function reaskAfterWatchdogKill(store: LedgerStore, run: StewardRunSummary): void {
  const submit = reaskSubmit
  if (submit === null) {
    console.error(
      `[steward] killed run ${run.id} has no router to re-ask its judgement: it stays unjudged`
    )
    return
  }
  try {
    if (runExit(store, run.id) !== null) {
      return
    }
  } catch (error) {
    console.error(`[steward] could not read the exit of killed run ${run.id}:`, error)
    return
  }
  try {
    // Not awaited: a judgement is a model call behind a serialized queue, and a watchdog pass that
    // waits on it would hold up every other run in the same minute. The failure is still loud.
    void submit(watchdogReaskTrigger(run)).catch((error: unknown) => {
      console.error(`[steward] re-ask of killed run ${run.id} failed:`, error)
    })
  } catch (error) {
    console.error(`[steward] could not submit the re-ask for killed run ${run.id}:`, error)
  }
}

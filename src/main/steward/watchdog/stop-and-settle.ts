import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'

/**
 * Stopping a run for a reason that is not the agent's own (M4 C-M4-22). The watchdog stops a process
 * and the exit observer closes a run; both are true statements about the same process, so the order
 * they land in must not decide what the ledger says happened.
 *
 * The rule the design writes in full: once the watchdog has recorded its termination, the run ends
 * `failed` — never `finished`. So the termination is recorded **before** the kill, and whoever settles
 * the run afterwards reads it. A stop the host could not confirm writes no state at all: "the stop
 * request returned" does not prove the process is gone, and marking it gone would let a second
 * attempt run beside the first.
 */

/** What a watchdog attempted, and what the ledger and host answered. */
export type StopAndSettleOutcome =
  | { kind: 'settled-failed' }
  /** The host says the process is still alive: nothing is written, a person is asked, nobody is replaced. */
  | { kind: 'still-live'; card: 'stop-unconfirmed' }
  /**
   * The host could not say whether it died. The termination is on record — the exit that follows
   * settles `failed` — and no state is written now: a watchdog that cannot confirm a kill must not
   * take a terminal state on its own.
   */
  | { kind: 'await-exit' }
  /** The runtime refused the stop and the run is still there: nothing written, next pass retries. */
  | { kind: 'refused' }
  /** The run was already terminal: the termination is still recorded, its state is not touched. */
  | { kind: 'already-ended' }

/** The host's answer to one stop: whether it proved the process died, and the card that may explain it. */
export type StopAdmission =
  | { stopped: true; ptyKilled: true }
  | { stopped: true; ptyKilled: false; ptyStopVerdict?: 'live' | 'unverifiable' }
  | { stopped: false; kind: 'already-ended' | 'failed' }

export type StopAndSettleInput = {
  store: LedgerStore
  run: StewardRunSummary
  at: number
  reason: 'silent' | 'no-progress'
  detail: string
  /** The runtime's stop, answering whether the process it closed is proven dead. */
  stop(runId: string): Promise<StopAdmission>
  /** The card that asks a person to look, when the host could not prove the kill. */
  cardKey(kind: 'silent' | 'no-progress' | 'stop-unconfirmed', runId: string): string
}

/** Whether a run's own state still says it may be settled — read before the kill, never after it. */
function inFlight(store: LedgerStore, runId: string): boolean {
  const state = store.getRun(runId)?.state
  return state !== undefined && IN_FLIGHT_RUN_STATES.has(state)
}

/**
 * The four states of C-M4-22, in the order the design demands: record the termination, ask the host
 * to stop, then let the answer decide what — if anything — gets written.
 *
 * The termination is written first on purpose. Writing it after the kill is what the review found
 * broken: the exit callback could settle the run `finished` in the gap, and the watchdog would then be
 * unable to correct it (the CAS only takes in-flight runs) while its card still said "killed".
 */
export async function stopAndSettle(input: StopAndSettleInput): Promise<StopAndSettleOutcome> {
  if (!inFlight(input.store, input.run.id)) {
    return { kind: 'already-ended' }
  }
  const admission = await input.stop(input.run.id)
  if (!admission.stopped) {
    // `already-ended`: the run ended on its own while this pass was deciding, and the exit observer
    // owns its ending. `failed`: the runtime refused the stop and the run is still there — no
    // conclusion, no card, no replacement, and the next pass sees the same silence.
    return admission.kind === 'already-ended' ? { kind: 'already-ended' } : { kind: 'refused' }
  }
  if (admission.ptyKilled) {
    input.store.terminateRunForWatchdog({
      run: { id: input.run.id, projectId: input.run.projectId },
      at: input.at,
      reason: input.reason,
      detail: input.detail,
      card: {
        kind: 'interrupted',
        taskId: input.run.taskId,
        dedupeKey: input.cardKey(input.reason, input.run.id),
        payload: JSON.stringify({ detail: input.detail, reason: input.reason, runId: input.run.id })
      }
    })
    return { kind: 'settled-failed' }
  }
  if (admission.ptyStopVerdict === 'live') {
    // The process is provably alive. Writing `failed` here would put a replacement beside a live
    // worker on the same worktree, which is the one thing C-M4-22's "stopped ≠ dead" rule exists to
    // prevent; a person is asked instead.
    input.store.appendProjectEventOnce({
      projectId: input.run.projectId,
      kind: 'interrupted',
      dedupeKey: input.cardKey('stop-unconfirmed', input.run.id),
      payload: JSON.stringify({
        detail: `${input.detail} The host says the process is still alive; it was not stopped.`,
        reason: input.reason,
        runId: input.run.id
      }),
      runId: input.run.id,
      taskId: input.run.taskId,
      at: input.at
    })
    return { kind: 'still-live', card: 'stop-unconfirmed' }
  }
  // Unverifiable (or no verdict at all): the kill was attempted and the process may already be gone.
  // Record why it was killed, so the exit that follows settles `failed`, and wait for that exit.
  // The kill was attempted and the process may already be gone: record *why* it was killed, without
  // the state, and let the exit that follows settle it — `settleRunOnce` reads the record and settles
  // `failed`. Writing `failed` here would mark a run dead on a stop the host never confirmed, and the
  // very exit this branch is waiting for would then find nothing left to settle.
  input.store.recordWatchdogTermination({
    run: { id: input.run.id, projectId: input.run.projectId },
    at: input.at,
    reason: input.reason,
    detail: input.detail
  })
  return { kind: 'await-exit' }
}

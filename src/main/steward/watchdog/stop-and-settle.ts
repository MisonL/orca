import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { isLookRun } from '../look/look-identity'
import { emitStewardChanged } from '../ledger/change-notifier'
import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import type { ProjectEventInsert } from '../ledger/store-inputs'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { runExit } from '../../ipc/steward-run-exit'
import type { WatchdogReason } from './watchdog-facts'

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
 *
 * What it also owes, and why the caller must hand it a router (M5 §4.11): a run proven dead here may be
 * a run no other path will ever ask about. The exit observer notifies only runs that are still open, and
 * the boot sweep needs a recorded exit the kill never writes. So the settlement asks the router for this
 * run's judgement itself — see `reaskKilledRun`.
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

/**
 * The host's answer to one stop: whether it proved the process died, what it said about the process,
 * and the card that may explain it. `ptyStopReason` is the host's own words (M5 §4.9, D-M5-12) and the
 * settlement is where they are turned into ledger fields. It is absent when the host had nothing to say:
 * an answer that is missing, empty or not text is normalized to no field by `admissionOf`, so the
 * settlement never sees one claim written two ways.
 */
export type StopAdmission =
  | { stopped: true; ptyKilled: true; ptyStopReason?: string }
  | {
      stopped: true
      ptyKilled: false
      ptyStopVerdict?: 'live' | 'unverifiable'
      ptyStopReason?: string
    }
  | { stopped: false; kind: 'already-ended' | 'failed' }

/** Handing the router a trigger is asking it to judge that run (M4's front door, M5 §4.11). */
export type ReaskSubmit = (trigger: RouterTrigger) => Promise<unknown>

export type StopAndSettleInput = {
  store: LedgerStore
  /**
   * The router this settlement may ask, once, about the run it ends. Required and never looked up from a
   * module global: a settlement that cannot name who will answer is the defect this exists to close, so
   * a caller without a router cannot reach this code at all.
   */
  reask: ReaskSubmit
  run: StewardRunSummary
  at: number
  /** Every reason `WatchdogReason` names, from one source: a new one lands here by the type, not by a
   *  list that can go stale. */
  reason: WatchdogReason
  detail: string
  /**
   * Structured facts the caller read at stop time; carried into the termination record's payload beside
   * the stop's own evidence, which the settlement writes from the host's answer (M5 §4.9, D-M5-12).
   */
  facts?: Readonly<Record<string, unknown>>
  /** The runtime's stop, answering whether the process it closed is proven dead. */
  stop(runId: string): Promise<StopAdmission>
  /**
   * The card that asks a person to look, when the host could not prove the kill. Undefined keeps the
   * default interrupted card (never written for a look, M5 §4.8); `null` writes none; an object
   * replaces it — the look pass's note card is the one caller that overrides, and it is written on
   * every path where the stop did not conclude, not only on a proven kill.
   */
  card?: Omit<ProjectEventInsert, 'projectId' | 'runId' | 'at'> | null
  /** The card that asks a person to look, when the host could not prove the kill. */
  cardKey(kind: WatchdogReason | 'stop-unconfirmed', runId: string): string
}

/** Whether a run's own state still says it may be settled — read before the kill, never after it. */
function inFlight(store: LedgerStore, runId: string): boolean {
  const state = store.getRun(runId)?.state
  return state !== undefined && IN_FLIGHT_RUN_STATES.has(state)
}

/**
 * C-M4-22's four states, in the order the design demands: **record the termination, ask the host to
 * stop, then let the answer decide what — if anything — else gets written.**
 *
 * The termination goes first because of what the exit observer does. A stopped PTY reports
 * `operator_close`, which settles `finished`; the observer runs synchronously inside the provider's
 * exit fan-out, possibly before `stop()` has even resolved. An observer that reads the record
 * therefore sees a watchdog kill, and settles `failed` — and an observer that read it first is
 * settled by `settleRunTo`, which reads the same record in the same transaction as the state write.
 * Recording it after the kill (the shape both reviews found) leaves a window in which `finished`
 * wins and cannot be corrected, because a terminal run is never taken again.
 */
export async function stopAndSettle(input: StopAndSettleInput): Promise<StopAndSettleOutcome> {
  if (!inFlight(input.store, input.run.id)) {
    return { kind: 'already-ended' }
  }
  // Written before the host is told anything: the record the exit observer and `settleRunTo` both
  // read. It is also the reason the record must not outlive a stop that provably did not take
  // effect — see the `retract` calls below.
  input.store.recordWatchdogTermination({
    run: { id: input.run.id, projectId: input.run.projectId },
    at: input.at,
    reason: input.reason,
    detail: input.detail,
    ...(input.facts === undefined ? {} : { facts: input.facts })
  })
  const answer = await askToStop(input)
  // `refused`: the runtime would not stop it and the run is still there. Nothing was killed, so the
  // record is retracted and the next pass asks again — otherwise a worker that eventually ends
  // normally would be reported as the steward's kill (`settleRunTo` reads any record as `failed`).
  // `already-ended`: it ended on its own while this pass was deciding; the exit observer owns its
  // ending, and the same retraction applies.
  if (answer === 'refused' || answer === 'already-ended') {
    input.store.retractWatchdogTermination(input.run.id)
    return { kind: answer }
  }
  const admission = answer
  // A look owes nobody an answer (M5 §4.8): its stop writes no default card — the look pass owns the
  // note, which it hands over through `card`.
  const look = isLookRun(input.store, input.run.id)
  if (admission.ptyKilled) {
    // The settlement writes the termination record itself: the one recorded before the stop has done
    // its work (any exit that raced the stop saw it), and a second copy would leave a run with two
    // records for one kill — every reader that counts them would count a kill that never happened.
    input.store.retractWatchdogTermination(input.run.id)
    const settlementCard = cardChoice(input, look)
    input.store.terminateRunForWatchdog({
      run: { id: input.run.id, projectId: input.run.projectId },
      at: input.at,
      reason: input.reason,
      detail: input.detail,
      facts: { ...input.facts, ...stopEvidence(admission) },
      settle: 'failed',
      ...(settlementCard === null ? {} : { card: settlementCard })
    })
    // One pass writes the run's ending and its card; nothing after this announces either.
    emitStewardChanged('decision', input.run.projectId)
    // The kill may be the only process fact this run ever gets: the exit observer asks about open runs
    // and the boot sweep needs a recorded exit, so a judgement not requested here is never requested
    // (M5 §4.11). It is owed to every killed run, not only to a look.
    reaskKilledRun(input)
    return { kind: 'settled-failed' }
  }
  if (admission.ptyStopVerdict === 'live') {
    // The process is provably alive. Writing `failed` here would put a replacement beside a live
    // worker on the same worktree — the one thing C-M4-22's "stopped ≠ dead" rule exists to prevent —
    // so no state is written and a person is asked. The record goes too: "still alive" is the
    // opposite of "the steward ended it", and keeping it would settle the alive run as `failed`
    // whenever it finishes normally.
    input.store.retractWatchdogTermination(input.run.id)
    // The caller's own note still lands: the stop did not conclude, and the look pass's note is the
    // only trace a person gets before the in-flight run gates every later day (final review F1).
    writeStopNote(input)
    if (look || input.card !== undefined) {
      // A look owes nobody a default card (M5 §4.8); its pass's note was the override, just written.
      return { kind: 'still-live', card: 'stop-unconfirmed' }
    }
    const wrote = input.store.appendProjectEventOnce({
      projectId: input.run.projectId,
      kind: 'interrupted',
      dedupeKey: input.cardKey('stop-unconfirmed', input.run.id),
      payload: JSON.stringify({
        detail: `${input.detail} The host says the process is still alive; it was not stopped.`,
        reason: input.reason,
        runId: input.run.id,
        ...stopEvidence(admission)
      }),
      runId: input.run.id,
      taskId: input.run.taskId,
      at: input.at
    })
    if (wrote) {
      emitStewardChanged('decision', input.run.projectId)
    }
    return { kind: 'still-live', card: 'stop-unconfirmed' }
  }
  // Unverifiable (or no verdict at all): the kill was asked for and the process may already be gone.
  // The record stays; the exit that follows is what settles the run. The caller's note lands here
  // too — a stop that never concludes must not leave the reason unsaid (final review F1).
  // The record itself predates the answer, so the answer is merged into it here (M5 §4.9, D-M5-12):
  // without this the ledger's only row for an unproven kill reads exactly like one for a proven one.
  input.store.annotateWatchdogTermination(input.run.id, stopEvidence(admission))
  writeStopNote(input)
  return { kind: 'await-exit' }
}

/** The cause this re-ask names: the ledger's own record of who ended the run. */
const WATCHDOG_REASK_CAUSE = 'watchdog-terminated'

/**
 * The question, in the id shape the contract fixes for a `run-ended` trigger
 * (`run:<runId>:<ptyId>:cause:<cause>`, `shared/steward-m3-types.ts`), so it reads as a sibling of
 * `buildRunEndedTrigger`'s rather than a third spelling. Its tail cannot collide with the trigger a real
 * exit mints, because `watchdog-terminated` is not one of `TerminalExitCause.kind`
 * (`operator_close`/`exited`/`signaled`/`unknown`) — a vocabulary dependency worth naming: if a host ever
 * added that kind, the damage would land in `runStateForExit` (a switch with no default, read by callers
 * that test for `null`), not in this id.
 *
 * Nor can an exit arriving AFTER this settlement raise a second question: the run is terminal by then and
 * `closeRunsForExitedPty` writes its `pty-exit` event only for runs still open. The reverse order is the
 * registered boundary, not covered here — an exit that proves nothing arrives first, is notified while the
 * run is open, and the settlement asks anyway (M5 §4.11 ①).
 */
function reaskTriggerOf(run: StewardRunSummary): RouterTrigger {
  return {
    kind: 'run-ended',
    // Stable per run and session: a settlement replayed for the same kill asks the same question, and the
    // claim table answers `already-settled` instead of spending a second judgement on it.
    id: ['run', run.id, run.ptyId, `cause:${WATCHDOG_REASK_CAUSE}`].join(':'),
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
 * Ask the router for the judgement this kill is the last chance to get (M5 §4.11).
 *
 * Four things stop it from asking, each one a case where somebody else already owns the question: the
 * host reported an exit (the observer notified while the run was open), the run already has a result row,
 * and the boot sweep's two ownership gates — no task row, or not a dispatch the router made. That pair is
 * copied on purpose from the same gates `reconcile-unjudged.ts` reads, so the two paths cannot disagree
 * about whose run this is; the exit-fact gate deliberately runs the other way, since this is the one
 * shape the sweep cannot reach alone (the kill writes no exit event; only a later host exit lets it in).
 *
 * It never throws, and every failure it *catches* is logged with the run id — which is not all of them.
 * A submission the router resolves as refused (`handled: false`) is dropped without a word, and a process
 * that ends while the judgement is queued logs nothing either. Nor is there full recovery: nothing retries
 * a refused submission, and the boot sweep only re-judges once the host's exit reached the ledger — a killed
 * run whose exit never landed is left unjudged forever (M5 §4.11 ③, narrowed by the 12-26 rehearsal).
 */
function reaskKilledRun(input: StopAndSettleInput): void {
  const { store, run, reask } = input
  try {
    if (runExit(store, run.id) !== null || store.getOutcome(run.id) !== null) {
      return
    }
    // The same two facts the boot sweep checks before judging a run (`reconcile-unjudged.ts`). The task
    // row is read per run here and prebuilt as a set there; the dispatch lookup is read per run in both.
    // `getTask` guards nothing the lookup below does not — it is a subset only while that lookup joins
    // `steward_tasks` (`ledger/store-router-run-reads.ts`). Drop the join and this gate stops being
    // redundant and starts being a branch no test covers.
    if (store.getTask(run.taskId) === null || store.findRouterDispatchRun(run.id) === null) {
      return
    }
  } catch (error) {
    console.error(`[steward] could not read what killed run ${run.id} still needs:`, error)
    return
  }
  try {
    // Not awaited: a judgement is a model call behind a serialized queue, and a watchdog pass that waited
    // on it would hold up every other run in the same minute. The failure is still loud.
    void reask(reaskTriggerOf(run)).catch((error: unknown) => {
      console.error(`[steward] re-ask of killed run ${run.id} failed:`, error)
    })
  } catch (error) {
    console.error(`[steward] could not submit the re-ask for killed run ${run.id}:`, error)
  }
}

/**
 * The stop's own evidence (M5 §4.9, D-M5-12), in the words the close contract uses. `ptyKilled` is
 * always written, because it is the value this settlement acted on; a verdict or a sentence is written
 * only when the host gave one — an absent field keeps meaning "the host never said", which is a
 * different fact from an empty one. Descriptive only: nothing that decides a run's state reads these.
 */
function stopEvidence(
  admission: Extract<StopAdmission, { stopped: true }>
): Record<string, unknown> {
  const verdict = admission.ptyKilled ? undefined : admission.ptyStopVerdict
  return {
    ptyKilled: admission.ptyKilled,
    ...(verdict === undefined ? {} : { ptyStopVerdict: verdict }),
    ...(admission.ptyStopReason === undefined ? {} : { ptyStopReason: admission.ptyStopReason })
  }
}

/** The host's answer to one stop: a proven/attempted close, or why it did not close anything. */
type StopAnswer = Extract<StopAdmission, { stopped: true }> | 'refused' | 'already-ended'

/** The host's answer to one stop, or a refusal it raised: a thrown stop is a stop that did not happen. */
async function askToStop(input: StopAndSettleInput): Promise<StopAnswer> {
  try {
    const admission = await input.stop(input.run.id)
    if (admission.stopped) {
      return admission
    }
    return admission.kind === 'already-ended' ? 'already-ended' : 'refused'
  } catch (error) {
    // One run the runtime could not reach must not abort the pass: the other runs are still judged,
    // and the next pass retries this one.
    console.error(`[steward] watchdog could not stop run ${input.run.id}:`, error)
    return 'refused'
  }
}

/** The settlement's card: the caller's override when it gave one, the default interrupted card otherwise. */
function cardChoice(
  input: StopAndSettleInput,
  look: boolean
): Omit<ProjectEventInsert, 'projectId' | 'runId' | 'at'> | null {
  if (input.card !== undefined) {
    return input.card
  }
  return look ? null : interruptCard(input)
}

/**
 * The caller's own card (a look's note), written whenever the stop did not conclude. The note's own
 * dedupe key keeps it to one row across the passes that keep retrying (final review F1).
 */
function writeStopNote(input: StopAndSettleInput): void {
  const card = input.card
  if (card === undefined || card === null) {
    return
  }
  const wrote = input.store.appendProjectEventOnce({
    projectId: input.run.projectId,
    kind: card.kind,
    dedupeKey: card.dedupeKey,
    payload: card.payload,
    runId: input.run.id,
    taskId: card.taskId ?? input.run.taskId,
    at: input.at
  })
  if (wrote) {
    emitStewardChanged('decision', input.run.projectId)
  }
}

/** The card that says the watchdog stopped this run, written with the settlement. */
function interruptCard(input: StopAndSettleInput) {
  return {
    kind: 'interrupted' as const,
    taskId: input.run.taskId,
    dedupeKey: input.cardKey(input.reason, input.run.id),
    payload: JSON.stringify({ detail: input.detail, reason: input.reason, runId: input.run.id })
  }
}

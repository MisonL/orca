import type { EscalationIntent, RuleContext } from './rules'
import {
  attemptsRemain,
  deferredEscalation,
  dispatchableDeferred,
  hasEnded,
  planOf,
  provesTheExit,
  reportOf,
  taskOf
} from './rules'

/**
 * Why a person has to decide, and which card they see. Everything the design gives
 * `escalate-ambiguous` lives here: a plan that could not be drafted, a full-access project, a
 * message without observable criteria, a rule vetoed in its scope (see `evaluate`), an exit that
 * proves nothing, an operator close with no report, spent attempts with nothing to settle, and a
 * queued dispatch that outlived its escalation window.
 */
export function escalationOf({ snapshot, trigger, draft }: RuleContext): EscalationIntent | null {
  const taskId = snapshot.targetRun?.taskId ?? null
  const approving = trigger.kind === 'human-action' && trigger.action === 'approve-dispatch-once'
  if (trigger.kind === 'message' || approving) {
    if (draft === null) {
      return { card: 'router-error', taskId, runId: null, detail: 'the plan could not be drafted' }
    }
    if (draft.acceptance.criteria.length === 0) {
      return {
        card: 'decision-pending',
        taskId,
        runId: null,
        detail: 'the task has no observable acceptance criteria'
      }
    }
    // An approval is what a full-access project requires; only automatic dispatch is barred.
    if (trigger.kind === 'message' && snapshot.projectPermission === 'full') {
      return {
        card: 'decision-pending',
        taskId,
        runId: null,
        detail: 'a full-access project is never dispatched automatically'
      }
    }
    return null
  }

  if (trigger.kind === 'run-ended') {
    // §2.3: an exit nobody proved leaves the run in flight for the next boot, so it must never be
    // settled — unless the ledger itself stopped the run: its own kill record proves the process is
    // gone (C-M4-22), and on the local-PTY fallback a steward stop is reported as `unknown`
    // (measured 2026-12-14, macOS test machine, daemon startup timed out) — refusing it there left a
    // report-bearing look unsettled for ever even though every fact needed was in the ledger.
    if (!provesTheExit(trigger.cause) && !snapshot.watchdogEnded) {
      return {
        card: 'interrupted',
        taskId,
        runId: trigger.runId,
        detail: `the run ended without a provable cause (${trigger.cause ?? 'none'})`
      }
    }
    if (snapshot.targetRun === null) {
      // The process is proven gone but the snapshot cannot name its run: the router cannot judge,
      // and waiting would swallow the trigger instead of showing the hole.
      return {
        card: 'router-error',
        taskId: null,
        runId: trigger.runId,
        detail: 'the trigger names a run the snapshot does not hold'
      }
    }
    // Stopping a run closes its terminal, so a watchdog's kill is reported to the router as an
    // `operator_close` exit (measured on macOS, 2026-12-11). The ledger's own record of the kill wins
    // over the exit's label: this is the run the watchdog stopped (C-M4-22), so it keeps the failure
    // path below — the retry while an attempt remains — rather than the operator's choice.
    if (
      trigger.cause === 'operator_close' &&
      !snapshot.watchdogEnded &&
      reportOf(snapshot) === null
    ) {
      return {
        card: 'router-error',
        taskId,
        runId: trigger.runId,
        detail: 'the operator closed the run and it left no report to verify'
      }
    }
    if (hasEnded(snapshot.targetRun) && reportOf(snapshot) !== null && snapshot.evidence === null) {
      return {
        card: 'router-error',
        taskId,
        runId: trigger.runId,
        detail: 'the run left a report but its evidence could not be read'
      }
    }
    // A full-access project's run is never replaced automatically (design §2.2), so its ending is a
    // question for a person: the card offers the task's plan, and only an approval starts it.
    if (
      hasEnded(snapshot.targetRun) &&
      reportOf(snapshot) === null &&
      snapshot.projectPermission === 'full' &&
      taskOf(snapshot) !== null
    ) {
      return {
        card: 'decision-pending',
        taskId,
        runId: trigger.runId,
        detail: 'a full-access project is never retried automatically'
      }
    }
    if (hasEnded(snapshot.targetRun) && reportOf(snapshot) === null) {
      const task = taskOf(snapshot)
      // With a plan: one more attempt while there is one left, otherwise the attempts are spent.
      // Without one, no attempt could be judged, so the run is handed over whatever the count says.
      if (task !== null && planOf(task) === null) {
        return {
          card: 'decision-pending',
          taskId,
          runId: trigger.runId,
          detail:
            'the run ended without a report, and its task has no acceptance plan to retry against'
        }
      }
      // A run a watchdog killed takes this same path (C-M4-22): it is a failure like any other, and
      // what follows is the retry while attempts remain, then the card.
      return attemptsRemain(task)
        ? null
        : {
            card: 'router-error',
            taskId,
            runId: trigger.runId,
            detail: 'the attempts are spent and the run left no report to settle'
          }
    }
    return null
  }

  if (trigger.kind !== 'tick') {
    return null
  }
  // A full-access project is never dispatched automatically (design §2.2) — a queued dispatch is no
  // exception: the permission changed after the queue entry was written, and starting it on a tick
  // would run the rule the person's approval exists for. It becomes their decision instead, and the
  // queue position goes with the card, so the work is not dispatched twice.
  const due = dispatchableDeferred(snapshot)
  if (due !== null && snapshot.projectPermission === 'full') {
    return {
      card: 'decision-pending',
      taskId: due.taskId,
      runId: null,
      detail:
        'a queued dispatch is due, but a full-access project is never dispatched automatically',
      consumesQueue: due.taskId
    }
  }
  return deferredEscalation(snapshot)
}

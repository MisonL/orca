import {
  SerializedRunWriter,
  type FinishRunResult,
  type WatchdogSettleInput
} from './store-run-writes'
import { insertProjectEventRow } from './project-event-insert'

/**
 * The watchdog's own write (M4 §6.1, C-M4-20 / C-M4-22), and it is deliberately **one** statement: the
 * termination is recorded *before* the host is asked to stop anything, so no exit that arrives during
 * the stop can be settled without seeing it. Writing it after the kill is what the reviews found
 * broken twice — the exit callback could settle the run `finished` in the gap, and a terminal state
 * cannot be corrected afterwards.
 */
export abstract class SerializedWatchdogWriter extends SerializedRunWriter {
  /**
   * Record that a watchdog is ending this run, and settle it when the host has proven the kill.
   *
   * `settle: 'failed'` is C-M4-22's proven-kill branch: state, event and the card that explains it, in
   * one transaction. `settle: 'needs-human'` is the same write for a person's own "stop" — their ending
   * is a question for them, not the steward's verdict, and the answer's own card records who asked.
   * `settle: 'await-exit'` writes the event alone: the host could not prove the kill, so the exit that
   * follows is what settles the run (through the same record).
   */
  terminateRunForWatchdog(input: WatchdogSettleInput & { settle: 'failed' | 'needs-human' }): {
    result: FinishRunResult
    cardId: number | null
  } {
    return this.runSerializedWrite(() => {
      const event = {
        kind: 'watchdog-terminated' as const,
        payload: JSON.stringify({ reason: input.reason, detail: input.detail }),
        at: input.at
      }
      const cardId =
        input.card === undefined
          ? null
          : insertProjectEventRow(this.db, {
              ...input.card,
              projectId: input.run.projectId,
              runId: input.run.id,
              at: input.at
            }).id
      // The settlement belongs to whoever is writing it: `failed` when a watchdog proved the kill, and
      // `needs-human` when a person pressed Stop. The record corrects only a *later* settler — the exit
      // observer of a killed process, which would otherwise read `operator_close` as a clean finish — so
      // it must never overrule the state this call was asked to write.
      const result = this.settleRunWithoutRecord(input.run.id, input.settle, input.at, event)
      return { result, cardId }
    })
  }

  /**
   * The termination alone, for the branch where the host could not prove the kill (`await-exit`) and where
   * a person's stop wants the ledger to remember why. The state is left alone on purpose: the exit that
   * follows settles the run, and `settleRunTo` reads this record when it does.
   */
  recordWatchdogTermination(input: Omit<WatchdogSettleInput, 'card'>): void {
    this.runSerializedWrite(() => {
      this.insertEvent({
        runId: input.run.id,
        kind: 'watchdog-terminated',
        payload: JSON.stringify({ reason: input.reason, detail: input.detail }),
        at: input.at
      })
    })
  }
}

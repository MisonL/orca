import {
  SerializedRunWriter,
  type FinishRunResult,
  type WatchdogSettleInput
} from './store-run-writes'
import { insertProjectEventRow } from './project-event-insert'

/**
 * The watchdog's own writes (M4 §6.1, C-M4-20 / C-M4-22). They extend the run writer because every
 * one of them is the same compare-and-swap `finishRun` performs, only with the card that explains the
 * kill in the same transaction: a run recorded as killed with no card saying so is a person asking
 * why a thing they were watching disappeared.
 */
export abstract class SerializedWatchdogWriter extends SerializedRunWriter {
  /**
   * Settle a run the watchdog stopped: terminal state, `watchdog-terminated` event and — when the
   * caller names one — its project card, in one transaction. `settled: false` means the exit observer
   * reached the run first; the card is still written, because the person is owed it either way.
   */
  terminateRunForWatchdog(input: WatchdogSettleInput): {
    result: FinishRunResult
    cardId: number | null
  } {
    return this.runSerializedWrite(() => {
      const result = this.settleRunOnce(input.run.id, 'failed', input.at, {
        kind: 'watchdog-terminated',
        payload: JSON.stringify({ reason: input.reason, detail: input.detail }),
        at: input.at
      })
      if (input.card === undefined) {
        return { result, cardId: null }
      }
      const { id } = insertProjectEventRow(this.db, {
        ...input.card,
        projectId: input.run.projectId,
        runId: input.run.id,
        at: input.at
      })
      return { result, cardId: id }
    })
  }

  /**
   * Record that a watchdog ended this run, without settling it (C-M4-22's unverifiable branch). The
   * state is left alone on purpose: the stop was not proven, and the exit that follows is what settles
   * the run — through the same record, which `settleRunOnce` reads.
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

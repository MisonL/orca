import type { FinishRunResult, WatchdogSettleInput } from './store-run-writes'
import { SerializedSuggestionWriter } from './store-suggestions'
import { insertProjectEventRow } from './project-event-insert'

/**
 * The watchdog's own write (M4 §6.1, C-M4-20 / C-M4-22), and it is deliberately **one** statement: the
 * termination is recorded *before* the host is asked to stop anything, so no exit that arrives during
 * the stop can be settled without seeing it. Writing it after the kill is what the reviews found
 * broken twice — the exit callback could settle the run `finished` in the gap, and a terminal state
 * cannot be corrected afterwards.
 */
export abstract class SerializedWatchdogWriter extends SerializedSuggestionWriter {
  /**
   * Record that a watchdog is ending this run, and settle it when the host has proven the kill.
   *
   * `settle: 'failed'` is C-M4-22's proven-kill branch: state, event and the card that explains it, in
   * one transaction. `settle: 'needs-human'` is the same write for a person's own "stop" — their ending
   * is a question for them, not the steward's verdict, and the answer's own card records who asked.
   * A host that could not prove the kill goes through `recordWatchdogTermination` instead: there is no
   * state to write, and the exit that follows is what settles the run.
   */
  terminateRunForWatchdog(input: WatchdogSettleInput & { settle: 'failed' | 'needs-human' }): {
    result: FinishRunResult
    cardId: number | null
  } {
    return this.runSerializedWrite(() => {
      const event = {
        kind: 'watchdog-terminated' as const,
        payload: JSON.stringify({ reason: input.reason, detail: input.detail, ...input.facts }),
        at: input.at
      }
      // The settlement belongs to whoever is writing it: `failed` when a watchdog proved the kill, and
      // `needs-human` when a person pressed Stop. The record corrects only a *later* settler — the exit
      // observer of a killed process, which would otherwise read `operator_close` as a clean finish — so
      // it must never overrule the state this call was asked to write. A run that is already terminal
      // keeps its state: the write below records the termination and returns `settled: false`.
      const result = this.settleRunWithoutRecord(input.run.id, input.settle, input.at, event)
      // Only the settlement that ends the run gets a card. A refused stop and a retried pass both land
      // here on a run whose ending already happened, and a card would ask a person to look at an
      // ending that is not theirs.
      if (!result.settled || input.card === undefined) {
        return { result, cardId: null }
      }
      const cardId = insertProjectEventRow(this.db, {
        ...input.card,
        projectId: input.run.projectId,
        runId: input.run.id,
        at: input.at
      }).id
      return { result, cardId }
    })
  }

  /**
   * The termination alone, for the branch where the host could not prove the kill (`await-exit`).
   * The state is left alone on purpose: the exit that follows settles the run, and `settleRunTo`
   * reads this record when it does.
   */
  recordWatchdogTermination(input: Omit<WatchdogSettleInput, 'card'>): void {
    this.runSerializedWrite(() => {
      // One stop is one record: a second caller arriving for the same run while the first is still
      // asking the host must not file a copy. Readers take existence or the last row, so the first
      // record already says everything the later duplicate could.
      if (this.watchdogTerminated(input.run.id)) {
        return
      }
      this.insertEvent({
        runId: input.run.id,
        kind: 'watchdog-terminated',
        payload: JSON.stringify({ reason: input.reason, detail: input.detail, ...input.facts }),
        at: input.at
      })
    })
  }

  /**
   * Take a termination record back, for the branches where the stop provably did not end anything:
   * the host refused it, the run had already ended, or the host says the process is still alive.
   * `settleRunTo` reads **any** record as "the steward killed this run", so a record left behind by
   * a stop that never took effect turns the worker's own later exit into `failed` — a clean finish
   * reported as a kill. Removing it restores the truth: nothing was stopped.
   *
   * Only called before a terminal state exists for the run; a settled run keeps its record, which
   * is the history of why it ended.
   */
  retractWatchdogTermination(runId: string): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare("DELETE FROM steward_events WHERE runId = ? AND kind = 'watchdog-terminated'")
        .run(runId)
    })
  }

  /**
   * Merge what the host answered into the termination record that was written **before** the stop
   * (M5 §4.9, D-M5-12). The record has to go first — that is what makes an exit landing during the
   * stop settle `failed` — so the verdict can only be attached afterwards, and it belongs on the row
   * already there rather than filed as a second one: readers take existence or the last row, and a
   * count of records is a count of kills.
   *
   * The row chosen is the row `watchdog-facts.ts` reads: `listEvents` orders by (`at`, `id`) descending
   * and reverses, so the subquery orders the same way rather than by insert order alone.
   *
   * No-op where there is nothing honest to merge into: no record (a refused or a live stop takes it
   * back, and annotating after that would invent a termination that was withdrawn), or a payload that
   * is not an object (`json_patch` raises over text that is not JSON at all, and merge-patch **replaces**
   * a JSON scalar or array wholesale — which would erase the `reason` every reader of this row needs).
   */
  annotateWatchdogTermination(runId: string, facts: Readonly<Record<string, unknown>>): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare(
          `UPDATE steward_events
              SET payload = json_patch(payload, ?)
            WHERE id = (
              SELECT id FROM steward_events
               WHERE runId = ? AND kind = 'watchdog-terminated'
               ORDER BY at DESC, id DESC
               LIMIT 1
            )
              AND json_valid(payload)
              AND json_type(payload) = 'object'`
        )
        .run(JSON.stringify(facts), runId)
    })
  }
}

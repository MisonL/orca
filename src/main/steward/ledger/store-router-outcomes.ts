import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import {
  OUTCOME_COLUMNS,
  OUTCOME_SUCCESSORS,
  isRunOutcome,
  toStewardRunOutcome
} from './router-rows'
import { SerializedDecisionWriter } from './store-decision'
import type { RunState } from './types'

/**
 * The business conclusion about a run, kept apart from the process fact `steward_runs.state`
 * (design §2.3): a run can be `finished` and `rejected`, or `failed` and still recoverable.
 *
 * The acceptance composite (outcome + decision in one commit) lives in the decision writer, since
 * it settles a decision; what lives here is the outcome table itself.
 */
export abstract class SerializedRouterOutcomeWriter extends SerializedDecisionWriter {
  /** A run's business outcome, or null when nothing has concluded about it yet. */
  getOutcome(runId: string): StewardRunOutcome | null {
    this.assertOpen()
    return this.readOutcome(runId)
  }

  /** Whether any of the task's runs is `accepted`: the only meaning of "done" (design §2.3). */
  isTaskAccepted(taskId: string): boolean {
    this.assertOpen()
    const row = this.db
      .prepare(
        "SELECT 1 AS found FROM steward_run_outcomes WHERE taskId = ? AND outcome = 'accepted' LIMIT 1"
      )
      .get(taskId)
    return row !== undefined
  }

  /** Move a task into a state. Tests and M4 only: M3 derives a task's state from its runs. */
  setTaskState(taskId: string, state: RunState): void {
    this.runSerializedWrite(() => {
      const row = this.db.prepare('SELECT id FROM steward_tasks WHERE id = ?').get(taskId)
      if (!row) {
        throw new Error(`steward ledger is missing task ${taskId}`)
      }
      this.db.prepare('UPDATE steward_tasks SET state = ? WHERE id = ?').run(state, taskId)
    })
  }

  private readOutcome(runId: string): StewardRunOutcome | null {
    const row = this.db
      .prepare(`SELECT ${OUTCOME_COLUMNS} FROM steward_run_outcomes WHERE runId = ?`)
      .get(runId)
    return row ? toStewardRunOutcome(row) : null
  }

  /**
   * The acceptance path's outcome write, for the composite in the decision writer: insert or advance
   * one run's outcome. Kept protected so `settleAcceptance` stays one transaction over both tables.
   */ protected advanceOutcome(
    outcome: StewardRunOutcome,
    at: number,
    evidenceJson?: string
  ): void {
    if (!isRunOutcome(outcome.outcome)) {
      throw new Error(
        `steward ledger refuses outcome ${String(outcome.outcome)}: not a run outcome`
      )
    }
    const evidence = evidenceJson ?? outcome.evidenceJson
    const current = this.readOutcome(outcome.runId)
    if (current === null) {
      this.db
        .prepare(
          `INSERT INTO steward_run_outcomes (runId, taskId, outcome, evidenceJson, decidedBy, at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          outcome.runId,
          outcome.taskId,
          outcome.outcome,
          evidence,
          outcome.decidedBy,
          outcome.at ?? at
        )
      return
    }
    if (!OUTCOME_SUCCESSORS[current.outcome].includes(outcome.outcome)) {
      throw new Error(
        `steward ledger outcome for run ${outcome.runId} is terminal: ${current.outcome} cannot become ${outcome.outcome}`
      )
    }
    this.db
      .prepare(
        'UPDATE steward_run_outcomes SET outcome = ?, evidenceJson = ?, decidedBy = ?, at = ? WHERE runId = ?'
      )
      .run(outcome.outcome, evidence, outcome.decidedBy, outcome.at ?? at, outcome.runId)
  }
}

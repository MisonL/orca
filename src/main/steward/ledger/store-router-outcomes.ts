import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import {
  ACCEPTED_OUTCOME,
  OUTCOME_COLUMNS,
  OUTCOME_SUCCESSORS,
  isRunOutcome,
  toStewardRunOutcome
} from './router-rows'
import { releaseOriginClaimsOfRun } from './dispatch-origin-claims'
import { settleReservationOfOutcome } from './settle-reservation'
import { nextUpdatedAt } from './ledger-cursor'
import { SerializedDecisionWriter } from './store-decision'
import type { RunState } from './types'

/**
 * The outcomes that end an external object's work, so the claim it held is released in the same
 * commit (M4 §5.1). `evidence-passed` waits for a person and `rejected` names a replacement attempt
 * that owns the object next; neither releases, and `needs-human` is a run state, not an outcome.
 */
const RELEASING_OUTCOMES: ReadonlySet<StewardRunOutcome['outcome']> = new Set<
  StewardRunOutcome['outcome']
>([ACCEPTED_OUTCOME, 'failed', 'not-verified'])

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
    // The word is `ACCEPTED_OUTCOME`, the same constant every other acceptance question reads.
    const row = this.db
      .prepare(
        'SELECT 1 AS found FROM steward_run_outcomes WHERE taskId = ? AND outcome = ? LIMIT 1'
      )
      .get(taskId, ACCEPTED_OUTCOME)
    return row !== undefined
  }

  /**
   * Delete the origin claim a run holds, in its own transaction (M5 §4.8). A look that passed its
   * evidence ends its object's work, but `evidence-passed` is not in the ending set (M4 §5.1 keeps
   * the claim for the person who still owes an answer there) — and changing that set would release
   * for every non-look task too. The caller decides which settlements release this way.
   */
  releaseOriginClaimForRun(runId: string): void {
    this.runSerializedWrite(() => {
      releaseOriginClaimsOfRun(this.db, runId)
    })
  }

  /**
   * Set a task's attempt count, stamping the row for the remote cursor (§6.4). Tests and the
   * recovery path use it; the router's own increments go through its dispatch and rollback writes.
   */
  setTaskAttemptCount(taskId: string, attemptCount: number): void {
    this.runSerializedWrite(() => {
      const row = this.db.prepare('SELECT id FROM steward_tasks WHERE id = ?').get(taskId)
      if (!row) {
        throw new Error(`steward ledger is missing task ${taskId}`)
      }
      this.db
        .prepare('UPDATE steward_tasks SET attemptCount = ?, updatedAt = ? WHERE id = ?')
        .run(attemptCount, nextUpdatedAt(this.db), taskId)
    })
  }

  /** Move a task into a state. Tests and M4 only: M3 derives a task's state from its runs. */
  setTaskState(taskId: string, state: RunState): void {
    this.runSerializedWrite(() => {
      const row = this.db.prepare('SELECT id FROM steward_tasks WHERE id = ?').get(taskId)
      if (!row) {
        throw new Error(`steward ledger is missing task ${taskId}`)
      }
      this.db
        .prepare('UPDATE steward_tasks SET state = ?, updatedAt = ? WHERE id = ?')
        .run(state, nextUpdatedAt(this.db), taskId)
    })
  }

  private readOutcome(runId: string): StewardRunOutcome | null {
    const row = this.db
      .prepare(`SELECT ${OUTCOME_COLUMNS} FROM steward_run_outcomes WHERE runId = ?`)
      .get(runId)
    return row ? toStewardRunOutcome(row) : null
  }

  /**
   * Whether `target` may replace the run's stored outcome: any outcome for a run with none yet, and
   * a listed successor otherwise. Pure — the caller can ask before it writes anything else.
   */
  protected outcomeTransitionAllowed(runId: string, target: StewardRunOutcome['outcome']): boolean {
    const current = this.readOutcome(runId)
    return current === null || OUTCOME_SUCCESSORS[current.outcome].includes(target)
  }

  /**
   * The acceptance path's outcome write, for the composite in the decision writer: insert or advance
   * one run's outcome. Kept protected so `settleAcceptance` stays one transaction over both tables.
   */
  protected advanceOutcome(outcome: StewardRunOutcome, at: number, evidenceJson?: string): void {
    this.checkOutcome(outcome)
    const current = this.readOutcome(outcome.runId)
    if (current !== null && !OUTCOME_SUCCESSORS[current.outcome].includes(outcome.outcome)) {
      throw new Error(
        `steward ledger outcome for run ${outcome.runId} is terminal: ${current.outcome} cannot become ${outcome.outcome}`
      )
    }
    const evidence = evidenceJson ?? outcome.evidenceJson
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
      this.releaseClaimOfEnding(outcome)
      settleReservationOfOutcome(this.db, outcome.runId, outcome.outcome, at)
      return
    }
    this.db
      .prepare(
        'UPDATE steward_run_outcomes SET outcome = ?, evidenceJson = ?, decidedBy = ?, at = ? WHERE runId = ?'
      )
      .run(outcome.outcome, evidence, outcome.decidedBy, outcome.at ?? at, outcome.runId)
    this.releaseClaimOfEnding(outcome)
    settleReservationOfOutcome(this.db, outcome.runId, outcome.outcome, at)
  }

  /**
   * The origin claim an ending releases (M4 §5.1): deleted in this same transaction, so "the work is
   * over" and "the object is free again" cannot be read apart — a crash in between would leave the
   * object blocked by a task that no longer exists.
   */
  private releaseClaimOfEnding(outcome: StewardRunOutcome): void {
    if (RELEASING_OUTCOMES.has(outcome.outcome)) {
      releaseOriginClaimsOfRun(this.db, outcome.runId)
    }
  }

  /** Refuse an outcome this build cannot read back, and one whose task a row cannot hold. */
  protected checkOutcome(outcome: StewardRunOutcome): void {
    if (!isRunOutcome(outcome.outcome)) {
      throw new Error(
        `steward ledger refuses outcome ${String(outcome.outcome)}: not a run outcome`
      )
    }
    if (typeof outcome.taskId !== 'string' || outcome.taskId === '') {
      // `steward_run_outcomes.taskId` is NOT NULL: a missing one is a caller bug, and letting SQLite
      // raise it means the error names a binding index instead of the field.
      throw new Error(`steward ledger outcome for run ${outcome.runId} names no task`)
    }
  }
}

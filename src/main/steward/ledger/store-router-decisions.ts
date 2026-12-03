import {
  isStewardHumanAction,
  isStewardRouterRule,
  isStewardRouterVerdictKind,
  type StewardDecision,
  type StewardRunOutcome
} from '../../../shared/steward-m3-types'
import {
  DECISION_COLUMNS,
  cardTargetId,
  toDecisionStage,
  toNullableString,
  toStewardDecision
} from './router-rows'
import { nextUpdatedAt } from './ledger-cursor'
import { requireRow } from './rows'
import {
  SerializedRouterAnswerWriter,
  verdictOfHumanAction,
  type AnswerPendingInput,
  type SettleDecisionInput
} from './store-router-answers'

export type { AnswerPendingInput, SettleDecisionInput } from './store-router-answers'

/**
 * The M3 decision surface: claims and settlements, the overrides that veto a rule, and the human
 * answer that consumes a card. The answer's own records and checks are one step down the chain
 * (`store-router-answers.ts`), and the dispatch write and run lookups below that.
 *
 * Every composite here is ONE `runSerializedWrite` calling the private SQL helpers in this chain.
 * They must never call another public store method: `runSerializedWrite` refuses a nested write, and
 * two public calls are two transactions — exactly the "accepted but the card still waits for you"
 * state design §0#29 forbids.
 */
export abstract class SerializedRouterDecisionWriter extends SerializedRouterAnswerWriter {
  /**
   * Claim a trigger: one row per `triggerId`, written `pending`. A second caller learns what the
   * first one did (`claimed: false` and the stage it is in) instead of writing a second decision,
   * so a redelivered message cannot dispatch twice (design §5).
   */
  claimTrigger(input: {
    projectId: string
    taskId: string | null
    runId: string | null
    triggerId: string
    inputJson: string
  }): { claimed: boolean; id: number; stage: 'pending' | 'applied' } {
    return this.runSerializedWrite(() => {
      const stamp = nextUpdatedAt(this.db)
      const inserted = this.db
        .prepare(
          `INSERT INTO steward_decisions
             (projectId, taskId, runId, triggerId, stage, ruleVersion, snapshotJson,
              snapshotDigest, at, rule, verdictKind, reason, inputJson, producedJson, updatedAt)
           VALUES (?, ?, ?, ?, 'pending', 1, '', '', ?, 'wait', 'wait', '', ?, NULL, ?)
           ON CONFLICT (triggerId) DO NOTHING`
        )
        .run(
          input.projectId,
          input.taskId,
          input.runId,
          input.triggerId,
          Date.now(),
          input.inputJson,
          stamp
        )
      const row = requireRow(
        this.db
          .prepare('SELECT id, stage FROM steward_decisions WHERE triggerId = ?')
          .get(input.triggerId),
        `decision for trigger ${input.triggerId}`
      )
      return {
        claimed: Number(inserted.changes) === 1,
        id: Number(row.id),
        stage: toDecisionStage(row.stage)
      }
    })
  }

  /**
   * Settle a claimed decision: the rule, the verdict, what it produced and the snapshot, in one
   * write. The rule and the verdict kind are checked against their enums *before* anything is
   * written, so a value this build cannot read back never reaches the table.
   *
   * A claim that is settled twice keeps whichever conclusion was written last: the router returns
   * early on an `applied` decision (design §5), so the second write is already a misuse.
   */
  settleDecision(id: number, input: SettleDecisionInput): void {
    if (!isStewardRouterRule(input.rule)) {
      throw new Error(`steward ledger refuses rule ${String(input.rule)}: not a router rule`)
    }
    if (!isStewardRouterVerdictKind(input.verdictKind)) {
      throw new Error(
        `steward ledger refuses verdict ${String(input.verdictKind)}: not a verdict kind`
      )
    }
    this.runSerializedWrite(() => {
      requireRow(
        this.db.prepare('SELECT id FROM steward_decisions WHERE id = ?').get(id),
        `decision ${id}`
      )
      this.writeDecisionRow(id, input, Date.now())
    })
  }

  /**
   * The automatic acceptance path: the run's outcome and the decision that produced it land in one
   * commit. The stored conclusion is kept (`reason`, `produced`, the snapshot) and the verdict kind
   * is set to `accept`.
   *
   * The outcome may be any that `OUTCOME_SUCCESSORS` allows — a passing acceptance concludes
   * `evidence-passed` (design §2.3), and only a person's answer moves it on to `accepted`. The
   * transition is checked first, through the same predicate the write uses, so there is one table
   * of legal moves and not two.
   */
  /**
   * A conclusion recorded whole: the run's outcome and the decision that reached it, in one commit
   * (design §2.1 — a conclusion, once reached, is never left half-written).
   *
   * `settleAcceptance` and `settleDecision` are the same two writes; running them as two transactions
   * leaves a window where the decision already says `applied` while still carrying the claim's
   * placeholder conclusion. A redelivery then answers `already-settled` and the real rule, produced
   * record and snapshot are lost for good — the replay cannot even tell what was judged.
   */
  settleConclusion(input: {
    decisionId: number
    outcome?: StewardRunOutcome
    decision: SettleDecisionInput
  }): void {
    // The same two checks `settleDecision` makes, and for the same reason: one conclusion cannot be
    // written through an entrance that validates and another that does not.
    if (!isStewardRouterRule(input.decision.rule)) {
      throw new Error(
        `steward ledger refuses rule ${String(input.decision.rule)}: not a router rule`
      )
    }
    if (!isStewardRouterVerdictKind(input.decision.verdictKind)) {
      throw new Error(
        `steward ledger refuses verdict ${String(input.decision.verdictKind)}: not a verdict kind`
      )
    }
    this.runSerializedWrite(() => {
      requireRow(
        this.db.prepare('SELECT id FROM steward_decisions WHERE id = ?').get(input.decisionId),
        `decision ${input.decisionId}`
      )
      const at = Date.now()
      if (input.outcome !== undefined) {
        this.advanceOutcome(input.outcome, at)
      }
      this.writeDecisionRow(input.decisionId, input.decision, at)
    })
  }

  settleAcceptance(input: {
    decisionId: number
    outcome: StewardRunOutcome
    /** The acceptance evidence recorded for the outcome row; defaults to the outcome's own copy. */
    evidenceJson?: string
  }): void {
    this.runSerializedWrite(() => {
      // The table allows `evidence-passed → rejected` for the human redo path; the automatic path
      // must not take it, so it is refused here before the table is even consulted.
      if (input.outcome.outcome === 'rejected' && this.passedEvidence(input.outcome.runId)) {
        throw new Error(
          'steward_outcome_transition: the automatic path cannot reject evidence it passed'
        )
      }
      // The transition is decided by `OUTCOME_SUCCESSORS` alone, and asked before any write.
      this.checkOutcomeTransition(input.outcome)
      const at = Date.now()
      // The outcome first: its refusal leaves the decision pending, so the two are never half-written.
      this.advanceOutcome(input.outcome, at, input.evidenceJson)
      this.applyConclusion(input.decisionId, { verdictKind: 'accept' }, at)
    })
  }

  /**
   * Release a claim the judgement found nothing to do in: the `pending` row is deleted, so a
   * redelivered trigger is judged afresh rather than answered `already-settled`, and the idle clock
   * leaves no decision behind. Only a `pending` row is ever deleted — an `applied` one holds a
   * conclusion and is refused (`false`, nothing written).
   */
  releaseClaim(decisionId: number): boolean {
    return this.runSerializedWrite(() => {
      const deleted = this.db
        .prepare("DELETE FROM steward_decisions WHERE id = ? AND stage = 'pending'")
        .run(decisionId)
      return Number(deleted.changes) === 1
    })
  }

  /** One decision by id, or null when the ledger has none. */
  getDecision(id: number): StewardDecision | null {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT ${DECISION_COLUMNS} FROM steward_decisions WHERE id = ?`)
      .get(id)
    return row ? toStewardDecision(row) : null
  }

  /** Decisions oldest first, optionally for one project, task or run; `limit` keeps the newest. */
  listDecisions(
    opts: { projectId?: string; taskId?: string; runId?: string; limit?: number } = {}
  ): StewardDecision[] {
    this.assertOpen()
    const where: string[] = []
    const params: (string | number)[] = []
    if (opts.projectId !== undefined) {
      where.push('projectId = ?')
      params.push(opts.projectId)
    }
    if (opts.taskId !== undefined) {
      where.push('taskId = ?')
      params.push(opts.taskId)
    }
    if (opts.runId !== undefined) {
      where.push('runId = ?')
      params.push(opts.runId)
    }
    const limit = opts.limit === undefined ? '' : ' LIMIT ?'
    if (opts.limit !== undefined) {
      params.push(opts.limit)
    }
    const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`
    const rows = this.db
      .prepare(
        `SELECT ${DECISION_COLUMNS} FROM steward_decisions${clause} ORDER BY id DESC${limit}`
      )
      .all(...params)
    // Newest first above so LIMIT means "the most recent", then handed back in ledger order.
    return rows.map(toStewardDecision).toReversed()
  }

  /**
   * A person's answer to a card, in one commit: the answer as a `human-action` event on the run, the
   * card's handled marker, the decision it settles, and the outcome it records. Any one of them
   * failing rolls all of them back — a card is never consumed without its answer landing.
   *
   * Every check runs before the first write, and the action check is the first thing in the
   * transaction. The handled marker is not repairable by a later failure: the card would come back
   * looking answered while dedupe refuses to write it again, so a bad answer has to fail while
   * nothing has been written yet.
   */
  answerPending(input: AnswerPendingInput): void {
    this.runSerializedWrite(() => {
      const action = input.action
      if (!isStewardHumanAction(action)) {
        throw new Error(`steward ledger refuses action ${String(action)}: not a human action`)
      }
      const card = requireRow(
        this.db
          .prepare(
            'SELECT runId, taskId, projectId, handledAt FROM steward_project_events WHERE id = ?'
          )
          .get(input.eventId),
        `event ${input.eventId}`
      )
      // A card is answered once. Answering it again would re-apply the answer's verdict to the
      // decision and, for an approval, spend the "just this once" a second time — a card rejected a
      // moment ago would dispatch anyway. `handledAt` is the ledger's own word for "already answered",
      // including an answer a person gave through the M2 marker.
      if (card.handledAt !== null && card.handledAt !== undefined) {
        throw new Error(
          `steward ledger refuses action ${action} for event ${String(input.eventId)}: the card has already been answered`
        )
      }
      const cardRunId = toNullableString(card.runId)
      if (input.decisionId !== undefined) {
        this.checkAnswerDecision(input.decisionId, {
          projectId: String(card.projectId),
          runId: cardRunId,
          taskId: toNullableString(card.taskId)
        })
      }
      // The card is the answer's subject: a caller naming a different run is answering a question
      // nobody asked of it, and the answer would land on a run the card never talked about.
      const namedRunId = input.runId ?? input.outcome?.runId ?? null
      if (namedRunId !== null && cardRunId !== null && namedRunId !== cardRunId) {
        throw new Error(
          `steward ledger refuses action ${action} for event ${String(input.eventId)}: it names run ${namedRunId}, but the card is about ${cardRunId}`
        )
      }
      const runId = namedRunId ?? cardRunId
      this.checkAnswerRun(action, runId)
      if (input.outcome !== undefined) {
        // `evidence-passed → rejected` exists for one answer only: "redo with feedback", which needs
        // the old attempt's conclusion reversed to say why a new one is being dispatched.
        if (
          input.outcome.outcome === 'rejected' &&
          action !== 'redo-output' &&
          this.passedEvidence(input.outcome.runId)
        ) {
          throw new Error(
            `steward_outcome_transition: only redo-output rejects evidence that passed, not ${action}`
          )
        }
        this.checkOutcomeTransition(input.outcome)
      }
      const at = Date.now()
      if (runId !== null) {
        this.insertEvent({
          runId,
          kind: 'human-action',
          payload: JSON.stringify({
            action,
            targetId: cardTargetId(input.eventId),
            ...(input.feedback === undefined ? {} : { feedback: input.feedback })
          }),
          at
        })
      }
      this.db
        .prepare(
          'UPDATE steward_project_events SET handledAt = COALESCE(handledAt, ?), updatedAt = ? WHERE id = ?'
        )
        .run(at, nextUpdatedAt(this.db), input.eventId)
      if (input.decisionId !== undefined) {
        // Only the verdict kind moves: the rule and the evidence stay as the router recorded them.
        const kind = verdictOfHumanAction(action)
        this.applyConclusion(input.decisionId, kind === undefined ? {} : { verdictKind: kind }, at)
      }
      if (input.outcome !== undefined) {
        this.advanceOutcome(input.outcome, at)
      }
    })
  }
}

import {
  isStewardHumanAction,
  isStewardRouterRule,
  isStewardRouterVerdictKind,
  type HumanAction,
  type RouterRule,
  type RouterVerdictKind,
  type StewardDecision,
  type StewardRunOutcome
} from '../../../shared/steward-m3-types'
import {
  DECISION_COLUMNS,
  cardTargetId,
  toDecisionStage,
  toNullableString,
  toRouterRule,
  toStewardDecision,
  toVerdictKind
} from './router-rows'
import { requireRow } from './rows'
import { SerializedRouterDispatchWriter } from './store-router-dispatch'

/**
 * The M3 decision surface: claims and settlements, the overrides that veto a rule, and the human
 * answer that consumes a card. The dispatch write and the run lookups are one step down the chain
 * (`store-router-dispatch.ts`).
 *
 * Every composite here is ONE `runSerializedWrite` calling the private SQL helpers in this chain.
 * They must never call another public store method: `runSerializedWrite` refuses a nested write, and
 * two public calls are two transactions — exactly the "accepted but the card still waits for you"
 * state design §0#29 forbids.
 */

/** The verdict columns `settleDecision` writes: the rule that decided, and what it concluded. */
export type SettleDecisionInput = {
  rule: RouterRule
  verdictKind: RouterVerdictKind
  /** The verdict's reason; an empty one is stored as the empty string. */
  reason: string | null
  /** Caller-serialized `ProducedJson`, or null when the verdict produced nothing. */
  producedJson: string | null
  snapshotJson: string
  snapshotDigest: string
  ruleVersion: number
}

/** A person's answer to a card, as `answerPending` records it. */
export type AnswerPendingInput = {
  eventId: number
  action: HumanAction
  decisionId?: number
  /** The caller's own text; recorded on the `human-action` event as given. */
  feedback?: string
  outcome?: StewardRunOutcome
  /** The run to record the answer on. Defaults to the outcome's run, then the card's own run. */
  runId?: string
}

/** What a composite inherits from the decision it settles: the conclusion as it was recorded. */
type DecisionConclusion = {
  rule: RouterRule
  verdictKind: RouterVerdictKind
  reason: string
  producedJson: string | null
  snapshotJson: string
  snapshotDigest: string
  ruleVersion: number
}

/**
 * The verdict a person's answer records. The answer decides the verdict's kind; the router's `rule`,
 * `reason`, `ruleVersion` and snapshot stay exactly as the router recorded them — a human answering
 * does not rewrite how the router judged. `acknowledge` and `stop-run` decide nothing that is a
 * verdict (there is no "stop" kind), so they leave the kind in place and only consume the card.
 */
const HUMAN_ACTION_VERDICT: Readonly<Partial<Record<HumanAction, RouterVerdictKind>>> = {
  'accept-output': 'accept',
  'redo-output': 'retry',
  'retry-once': 'retry',
  'approve-dispatch-once': 'dispatch',
  'reject-dispatch': 'escalate'
}

/** Answers that are about a run: without one there is nowhere to record the action. */
const RUN_SCOPED_ACTIONS: ReadonlySet<HumanAction> = new Set([
  'accept-output',
  'redo-output',
  'retry-once',
  'stop-run'
])

export abstract class SerializedRouterDecisionWriter extends SerializedRouterDispatchWriter {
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
      const inserted = this.db
        .prepare(
          `INSERT INTO steward_decisions
             (projectId, taskId, runId, triggerId, stage, ruleVersion, snapshotJson,
              snapshotDigest, at, rule, verdictKind, reason, inputJson, producedJson)
           VALUES (?, ?, ?, ?, 'pending', 1, '', '', ?, 'wait', 'wait', '', ?, NULL)
           ON CONFLICT (triggerId) DO NOTHING`
        )
        .run(
          input.projectId,
          input.taskId,
          input.runId,
          input.triggerId,
          Date.now(),
          input.inputJson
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

  /** One decision by id, or null when the ledger has none. */
  getDecision(id: number): StewardDecision | null {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT ${DECISION_COLUMNS} FROM steward_decisions WHERE id = ?`)
      .get(id)
    return row ? toStewardDecision(row) : null
  }

  /** Decisions oldest first, optionally for one project or one task; `limit` keeps the newest. */
  listDecisions(
    opts: { projectId?: string; taskId?: string; limit?: number } = {}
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
        this.db.prepare('SELECT runId FROM steward_project_events WHERE id = ?').get(input.eventId),
        `event ${input.eventId}`
      )
      if (input.decisionId !== undefined) {
        this.readConclusion(input.decisionId)
      }
      const runId = input.runId ?? input.outcome?.runId ?? toNullableString(card.runId)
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
          'UPDATE steward_project_events SET handledAt = COALESCE(handledAt, ?) WHERE id = ?'
        )
        .run(at, input.eventId)
      if (input.decisionId !== undefined) {
        // Only the verdict kind moves: the rule and the evidence stay as the router recorded them.
        this.applyConclusion(input.decisionId, { verdictKind: HUMAN_ACTION_VERDICT[action] }, at)
      }
      if (input.outcome !== undefined) {
        this.advanceOutcome(input.outcome, at)
      }
    })
  }

  /** Whether the run's stored conclusion is `evidence-passed` — the state only a person may leave. */
  private passedEvidence(runId: string): boolean {
    return this.getOutcome(runId)?.outcome === 'evidence-passed'
  }

  /**
   * Refuse an outcome the state table does not allow, before anything is written. Reads through the
   * same predicate the write uses (`OUTCOME_SUCCESSORS`), so a composite and a direct write cannot
   * disagree on what is legal.
   */
  private checkOutcomeTransition(outcome: StewardRunOutcome): void {
    this.checkOutcome(outcome)
    if (this.outcomeTransitionAllowed(outcome.runId, outcome.outcome)) {
      return
    }
    const current = this.getOutcome(outcome.runId)
    throw new Error(
      `steward_outcome_transition: outcome for run ${outcome.runId} is terminal: ${String(current?.outcome)} cannot become ${outcome.outcome}`
    )
  }

  /**
   * The run an answer needs: a run-scoped action cannot proceed without one, and a run it names must
   * be one the ledger holds — writing a `human-action` event onto a phantom run id would leave an
   * answer nothing can attribute.
   */
  private checkAnswerRun(action: HumanAction, runId: string | null): void {
    if (runId === null) {
      if (RUN_SCOPED_ACTIONS.has(action)) {
        throw new Error(`steward ledger answer ${action} names no run`)
      }
      return
    }
    requireRow(
      this.db.prepare('SELECT id FROM steward_runs WHERE id = ?').get(runId),
      `run ${runId}`
    )
  }

  /**
   * Read the decision a composite is settling, refusing an id the ledger does not hold. The row is
   * answered as recorded: a still-`pending` claim carries the placeholder its claim wrote, and a
   * composite keeps it rather than inventing a conclusion the router never reached.
   */
  private readConclusion(id: number): DecisionConclusion {
    const row = requireRow(
      this.db
        .prepare(
          'SELECT rule, verdictKind, reason, producedJson, snapshotJson, snapshotDigest, ruleVersion FROM steward_decisions WHERE id = ?'
        )
        .get(id),
      `decision ${id}`
    )
    return {
      rule: toRouterRule(row.rule),
      verdictKind: toVerdictKind(row.verdictKind),
      reason: String(row.reason),
      producedJson: toNullableString(row.producedJson),
      snapshotJson: String(row.snapshotJson),
      snapshotDigest: String(row.snapshotDigest),
      ruleVersion: Number(row.ruleVersion)
    }
  }

  /**
   * Settle a decision from a composite: keep the conclusion it recorded and apply the verdict this
   * path reached. `{}` means "consume it, keep everything" — what `acknowledge` does to a card.
   */
  private applyConclusion(
    id: number,
    change: { verdictKind?: RouterVerdictKind },
    at: number
  ): void {
    const previous = this.readConclusion(id)
    // An action with no verdict of its own (`acknowledge`) keeps the kind it found.
    const verdict = change.verdictKind === undefined ? {} : { verdictKind: change.verdictKind }
    this.writeDecisionRow(id, { ...previous, ...verdict }, at)
  }

  /** The one UPDATE that applies a verdict to a claimed row. Nothing here decides what to write. */
  private writeDecisionRow(id: number, input: SettleDecisionInput, at: number): void {
    this.db
      .prepare(
        `UPDATE steward_decisions
            SET stage = 'applied', rule = ?, verdictKind = ?, reason = ?, producedJson = ?,
                snapshotJson = ?, snapshotDigest = ?, ruleVersion = ?, at = ?
          WHERE id = ?`
      )
      .run(
        input.rule,
        input.verdictKind,
        input.reason ?? '',
        input.producedJson,
        input.snapshotJson,
        input.snapshotDigest,
        input.ruleVersion,
        at,
        id
      )
  }
}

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
 * What a person's answer concludes. The card asked a question; the answer decides it, so the
 * decision's verdict is the human's, not the escalation's. `acknowledge` and `stop-run` decide
 * nothing about the rule — they consume the card and leave the recorded verdict in place.
 */
const HUMAN_ACTION_VERDICT: Readonly<
  Partial<Record<HumanAction, { rule: RouterRule; verdictKind: RouterVerdictKind }>>
> = {
  'accept-output': { rule: 'accept-report', verdictKind: 'accept' },
  'redo-output': { rule: 'retry-run', verdictKind: 'retry' },
  'retry-once': { rule: 'retry-run', verdictKind: 'retry' },
  'approve-dispatch-once': { rule: 'dispatch-task', verdictKind: 'dispatch' },
  'reject-dispatch': { rule: 'escalate-ambiguous', verdictKind: 'escalate' }
}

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
   * commit. The stored conclusion is kept (`reason`, `produced`, the snapshot) and the verdict is
   * the one this path reached — `accept-report` concluding `accept`. An outcome may only move
   * forward; anything else is refused before a row is touched.
   */
  settleAcceptance(input: {
    decisionId: number
    outcome: StewardRunOutcome
    /** The acceptance evidence recorded for the outcome row; defaults to the outcome's own copy. */
    evidenceJson?: string
  }): void {
    this.runSerializedWrite(() => {
      const at = Date.now()
      // The outcome first: its refusal (a terminal outcome, an unknown outcome kind) leaves the
      // decision pending, so the two are never half-written.
      this.advanceOutcome(input.outcome, at, input.evidenceJson)
      this.applyConclusion(input.decisionId, { rule: 'accept-report', verdictKind: 'accept' }, at)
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
   * The answer is the verdict (design §2.4: the human decides, the router only escalated), so the
   * decision becomes `applied` with the verdict the action stands for and keeps the rest of the
   * recorded conclusion — `reason`, `produced`, the snapshot. An answer that decides nothing about
   * the rule (acknowledge, stop-run) keeps the verdict it found.
   */
  answerPending(input: AnswerPendingInput): void {
    if (!isStewardHumanAction(input.action)) {
      throw new Error(`steward ledger refuses action ${String(input.action)}: not a human action`)
    }
    const verdict = HUMAN_ACTION_VERDICT[input.action]
    this.runSerializedWrite(() => {
      const at = Date.now()
      const card = requireRow(
        this.db.prepare('SELECT runId FROM steward_project_events WHERE id = ?').get(input.eventId),
        `event ${input.eventId}`
      )
      const cardRunId = card.runId === null || card.runId === undefined ? null : String(card.runId)
      const runId = input.runId ?? input.outcome?.runId ?? cardRunId
      if (runId !== null) {
        this.insertEvent({
          runId,
          kind: 'human-action',
          payload: JSON.stringify({
            action: input.action,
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
        this.applyConclusion(input.decisionId, verdict ?? {}, at)
      }
      if (input.outcome !== undefined) {
        this.advanceOutcome(input.outcome, at)
      }
    })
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
   * path reached. `{}` means "consume it, keep everything": what `answerPending` does to a card's
   * decision.
   */
  private applyConclusion(
    id: number,
    verdict: Partial<Pick<DecisionConclusion, 'rule' | 'verdictKind'>>,
    at: number
  ): void {
    this.writeDecisionRow(id, { ...this.readConclusion(id), ...verdict }, at)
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

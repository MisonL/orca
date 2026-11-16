import type {
  HumanAction,
  RouterRule,
  RouterVerdictKind,
  StewardRunOutcome
} from '../../../shared/steward-m3-types'
import { toNullableString, toRouterRule, toVerdictKind } from './router-rows'
import { nextUpdatedAt } from './ledger-cursor'
import { requireRow } from './rows'
import { SerializedRouterDispatchWriter } from './store-router-dispatch'

/**
 * The answering half of the M3 decision surface: the records a person's answer is written with, and
 * the checks and writes the answer composites share. One step below `store-router-decisions.ts` on
 * the same chain, so the decision file stays about judgements and every answer still lands as one
 * `runSerializedWrite` or none.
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
  /** The judgement's inputs (v9, M4 C-M4-24). Omitted by the human-answer path, which keeps what the
   *  judgement recorded; `null` on a row written before v9. */
  triggerJson?: string | null
  draftJson?: string | null
  draftDigest?: string | null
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
export const HUMAN_ACTION_VERDICT: Readonly<Partial<Record<HumanAction, RouterVerdictKind>>> = {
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

/** The verdict kind a person's answer records, or undefined when the answer decides none. */
export function verdictOfHumanAction(action: HumanAction): RouterVerdictKind | undefined {
  return HUMAN_ACTION_VERDICT[action]
}

export abstract class SerializedRouterAnswerWriter extends SerializedRouterDispatchWriter {
  /** Whether the run's stored conclusion is `evidence-passed` — the state only a person may leave. */
  protected passedEvidence(runId: string): boolean {
    return this.getOutcome(runId)?.outcome === 'evidence-passed'
  }

  /**
   * The decision an answer names has to be the one that asked this card's question. Without this a
   * caller-supplied id could rewrite another decision's verdict — including a decision about another
   * project, run or task, whose card the person never saw.
   *
   * A card with no run (a project-level card) constrains only the project and the task; a decision
   * that names no run or task is a claim about the trigger itself and is left alone.
   *
   * The stage is deliberately not checked: a card is written before its decision is settled, so a
   * crash in between leaves a card whose decision is still `pending` — and refusing that answer would
   * leave the person holding a card they can never close.
   */
  protected checkAnswerDecision(
    decisionId: number,
    card: { projectId: string; runId: string | null; taskId: string | null }
  ): void {
    const row = requireRow(
      this.db
        .prepare('SELECT projectId, runId, taskId FROM steward_decisions WHERE id = ?')
        .get(decisionId),
      `decision ${decisionId}`
    )
    const projectId = String(row.projectId)
    const runId = toNullableString(row.runId)
    const taskId = toNullableString(row.taskId)
    const mismatch = (field: string, want: string, got: string | null): Error =>
      new Error(
        `steward ledger refuses to answer decision ${decisionId}: its ${field} is ${String(got)}, but the card's is ${want}`
      )
    if (projectId !== card.projectId) {
      throw mismatch('project', card.projectId, projectId)
    }
    if (card.runId !== null && runId !== null && runId !== card.runId) {
      throw mismatch('run', card.runId, runId)
    }
    if (card.taskId !== null && taskId !== null && taskId !== card.taskId) {
      throw mismatch('task', card.taskId, taskId)
    }
  }

  /**
   * Refuse an outcome the state table does not allow, before anything is written. Reads through the
   * same predicate the write uses (`OUTCOME_SUCCESSORS`), so a composite and a direct write cannot
   * disagree on what is legal.
   */
  protected checkOutcomeTransition(outcome: StewardRunOutcome): void {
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
  protected checkAnswerRun(action: HumanAction, runId: string | null): void {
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
  protected readConclusion(id: number): DecisionConclusion {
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
  protected applyConclusion(
    id: number,
    change: { verdictKind?: RouterVerdictKind },
    at: number
  ): void {
    const previous = this.readConclusion(id)
    // A person's answer can replace the verdict the rule reached — approving a card over a vetoed or
    // ambiguous judgement records `dispatch` where the row said `escalate`. That is a deliberate
    // rewrite, and `--verify` has to be told which conclusion it replaced, or a legitimate answer
    // reads as tampering (M4 C-M4-24). One with no verdict of its own (`acknowledge`) keeps the kind
    // it found.
    const verdict =
      change.verdictKind === undefined || change.verdictKind === previous.verdictKind
        ? {}
        : {
            verdictKind: change.verdictKind,
            producedJson: withRewriteMarker(previous.producedJson, previous)
          }
    this.writeDecisionRow(id, { ...previous, ...verdict }, at)
  }

  /** The one UPDATE that applies a verdict to a claimed row. Nothing here decides what to write. */
  protected writeDecisionRow(id: number, input: SettleDecisionInput, at: number): void {
    // The remote cursor's stamp rides the same UPDATE, so "the row changed" and "the client will
    // see it" are one transaction (M4 §6.4).
    const stamp = nextUpdatedAt(this.db)
    this.db
      .prepare(
        `UPDATE steward_decisions
            SET stage = 'applied', rule = ?, verdictKind = ?, reason = ?, producedJson = ?,
                snapshotJson = ?, snapshotDigest = ?, ruleVersion = ?, at = ?,
                triggerJson = COALESCE(?, triggerJson),
                draftJson = COALESCE(?, draftJson),
                draftDigest = COALESCE(?, draftDigest), updatedAt = ?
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
        input.triggerJson ?? null,
        input.draftJson ?? null,
        input.draftDigest ?? null,
        stamp,
        id
      )
  }
}

/**
 * The produced record with the pre-rewrite judgement attached, for a conclusion a person's answer
 * changed. `produced` is the decision's free-form column, and `actionRewrite` is where `--verify`
 * looks for what a rewrite replaced (M4 C-M4-24). A record that already carries one keeps it: only
 * the first rewrite is the judgement's own.
 */
function withRewriteMarker(
  producedJson: string | null,
  previous: DecisionConclusion
): string | null {
  if (producedJson === null) {
    return null
  }
  let produced: unknown
  try {
    produced = JSON.parse(producedJson)
  } catch {
    return producedJson
  }
  if (typeof produced !== 'object' || produced === null || 'actionRewrite' in produced) {
    return producedJson
  }
  return JSON.stringify({
    ...(produced as Record<string, unknown>),
    actionRewrite: { rule: previous.rule, kind: previous.verdictKind }
  })
}

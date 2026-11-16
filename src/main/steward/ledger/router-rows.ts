/**
 * Reading the M3 rows back: the column lists, the enum guards and the row→entity conversions the
 * router writers share. Same split as `rows.ts` (which owns the M1/M2 tables), and the same rule:
 * a value this build cannot represent is reported as an unreadable ledger, never coerced.
 */
import {
  isStewardRouterRule,
  isStewardRouterVerdictKind,
  type RouterRule,
  type RouterVerdictKind,
  type StewardDecision,
  type StewardRunOutcome
} from '../../../shared/steward-m3-types'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import { STEWARD_LEDGER_UNREADABLE } from './errors'

/** The decision columns in table order. */
export const DECISION_COLUMNS =
  'id, projectId, taskId, runId, triggerId, stage, ruleVersion, snapshotJson, snapshotDigest, at, rule, verdictKind, reason, inputJson, producedJson, triggerJson, draftJson, draftDigest'

/** The outcome columns in table order. */
export const OUTCOME_COLUMNS = 'runId, taskId, outcome, evidenceJson, decidedBy, at'

/** The one outcome that means done: a person accepted the output, and nothing else does. */
export const ACCEPTED_OUTCOME: StewardRunOutcome['outcome'] = 'accepted'

/**
 * Every outcome that may follow the stored one.
 * - `evidence-passed` waits for a person: it becomes `accepted` when they accept the output, and
 *   `rejected` when they ask for a redo with feedback (design §2.4, the card's second action). That
 *   `rejected` edge belongs to the human redo path only — a retry needs the old attempt's conclusion
 *   reversed to have a reason to exist — so `settleAcceptance`, the automatic path, refuses it
 *   explicitly. No automatic downgrade of passed evidence: `failed` and `not-verified` are not
 *   reachable from `evidence-passed`.
 * - `rejected` is not terminal (design §2.3): a retried attempt that succeeds moves it to
 *   `evidence-passed`, and giving up on the retry moves it to `failed`. Stating the same conclusion
 *   again is allowed, because a person's answer is written before the trigger it asks for is
 *   claimed: a crash in between leaves a `rejected` run whose redo was never dispatched, and asking
 *   again must be able to say "rejected" a second time rather than be refused as a step backwards.
 * - `accepted`, `failed` and `not-verified` are terminal: an acceptance is never undone by a later
 *   report, and a failure is not silently promoted.
 */
export const OUTCOME_SUCCESSORS: Readonly<
  Record<StewardRunOutcome['outcome'], readonly StewardRunOutcome['outcome'][]>
> = {
  'evidence-passed': ['evidence-passed', ACCEPTED_OUTCOME, 'rejected'],
  rejected: ['evidence-passed', 'failed', 'rejected'],
  [ACCEPTED_OUTCOME]: [ACCEPTED_OUTCOME],
  'not-verified': ['not-verified'],
  failed: ['failed']
}

export function isRunOutcome(value: unknown): value is StewardRunOutcome['outcome'] {
  return typeof value === 'string' && value in OUTCOME_SUCCESSORS
}

/** A stored decision row as the router reads it. */
export function toStewardDecision(row: SqliteRow): StewardDecision {
  return {
    id: Number(row.id),
    at: Number(row.at),
    projectId: String(row.projectId),
    taskId: toNullableString(row.taskId),
    runId: toNullableString(row.runId),
    triggerId: String(row.triggerId),
    stage: toDecisionStage(row.stage),
    rule: toRouterRule(row.rule),
    verdict: { kind: toVerdictKind(row.verdictKind), reason: String(row.reason) },
    input: toDecisionInput(row.inputJson),
    produced: toProducedJson(row.producedJson),
    snapshotJson: String(row.snapshotJson),
    snapshotDigest: String(row.snapshotDigest),
    ruleVersion: Number(row.ruleVersion),
    // v9 (M4 C-M4-24): the inputs `--verify` rejudges with. A pre-v9 row reads them as null, which is
    // exactly the "not rejudgeable" answer — never an empty string that looks like a real input.
    triggerJson: toNullableString(row.triggerJson),
    draftJson: toNullableString(row.draftJson),
    draftDigest: toNullableString(row.draftDigest)
  }
}

export function toStewardRunOutcome(row: SqliteRow): StewardRunOutcome {
  if (!isRunOutcome(row.outcome)) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
  return {
    runId: String(row.runId),
    taskId: String(row.taskId),
    outcome: row.outcome,
    evidenceJson: String(row.evidenceJson),
    decidedBy: String(row.decidedBy),
    at: Number(row.at)
  }
}

export function toDecisionStage(value: SqliteRow[string]): StewardDecision['stage'] {
  if (value === 'pending' || value === 'applied') {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

export function toRouterRule(value: SqliteRow[string]): RouterRule {
  if (isStewardRouterRule(value)) {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

export function toVerdictKind(value: SqliteRow[string]): RouterVerdictKind {
  if (isStewardRouterVerdictKind(value)) {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

/** `inputJson` is the caller's canonical copy; a shape this build cannot read is a corrupt ledger. */
function toDecisionInput(value: SqliteRow[string]): StewardDecision['input'] {
  const parsed: unknown = typeof value === 'string' ? parseJson(value) : undefined
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
  const input = parsed as Record<string, unknown>
  const runIds = input.runIds ?? []
  const taskIds = input.taskIds ?? []
  if (!Array.isArray(runIds) || !Array.isArray(taskIds)) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
  return {
    message: typeof input.message === 'string' ? input.message : '',
    runIds: runIds.map(String),
    taskIds: taskIds.map(String)
  }
}

/** `producedJson` is the caller's `ProducedJson`; the store only checks it is an object. */
function toProducedJson(value: SqliteRow[string]): StewardDecision['produced'] {
  if (value === null || value === undefined) {
    return null
  }
  const parsed: unknown = parseJson(String(value))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
  return parsed
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
}

export function toNullableString(value: SqliteRow[string]): string | null {
  return value === null || value === undefined ? null : String(value)
}

/** What a `human-action` event names as its target: the card it consumed, addressed by row id. */
export function cardTargetId(eventId: number): string {
  return `event:${String(eventId)}`
}

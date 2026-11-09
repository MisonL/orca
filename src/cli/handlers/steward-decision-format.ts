import { createHash } from 'node:crypto'
import type { ProducedJson, StewardDecision } from '../../shared/steward-m3-types'
import { formatTimestamp } from './steward-ledger-format'

/**
 * The output layer of `steward ledger decisions`: what a decision looks like when it is printed.
 *
 * Design §5: masking happens here and only here. The ledger keeps `message`, `reason`, the dispatch
 * goal and the acceptance criteria verbatim, and `--verify` digests them verbatim too — so none of
 * the masking below may creep into what is stored or what is hashed.
 */

/** What stands in for a recorded text when it is not printed. */
export const SENSITIVE_PLACEHOLDER = '…（含提示词，已隐藏）'

/** `snapshotDigest` as the router settles it: sha256, hex, of the exact `snapshotJson` string. */
export function snapshotDigestOf(snapshotJson: string): string {
  return createHash('sha256').update(snapshotJson, 'utf8').digest('hex')
}

/** One decision as the CLI prints it: the recorded facts, with the recorded text masked. */
export type DecisionView = {
  id: number
  at: number
  projectId: string
  taskId: string | null
  runId: string | null
  triggerId: string
  stage: StewardDecision['stage']
  rule: StewardDecision['rule']
  verdict: StewardDecision['verdict']
  input: StewardDecision['input']
  produced: ProducedJson | null
  ruleVersion: number
  snapshotDigest: string
}

/**
 * The default listing: the facts a replay works from (ids, rule, kind, digest) with every recorded
 * text masked. The snapshot copy is left out on purpose — `--verify` prints it, and the digest
 * beside it already says whether that copy would still match.
 */
export function toDecisionView(decision: StewardDecision, includeSensitive: boolean): DecisionView {
  const mask = (text: string): string => (text === '' ? '' : SENSITIVE_PLACEHOLDER)
  return {
    id: decision.id,
    at: decision.at,
    projectId: decision.projectId,
    taskId: decision.taskId,
    runId: decision.runId,
    triggerId: decision.triggerId,
    stage: decision.stage,
    rule: decision.rule,
    verdict: includeSensitive
      ? decision.verdict
      : { kind: decision.verdict.kind, reason: mask(decision.verdict.reason) },
    input: includeSensitive
      ? decision.input
      : { ...decision.input, message: mask(decision.input.message) },
    produced: includeSensitive ? decision.produced : maskProduced(decision.produced, mask),
    ruleVersion: decision.ruleVersion,
    snapshotDigest: decision.snapshotDigest
  }
}

/**
 * `produced` with the dispatch's goal and acceptance criteria masked. Those two are recorded text;
 * the ids, the agent name, the permission level and `readonly` are facts about the dispatch. The
 * stored JSON may carry `dispatch.acceptance` (design §2.1) even though `ProducedJson` does not name
 * it, so the walk is structural rather than typed.
 */
function maskProduced(
  produced: ProducedJson | null,
  mask: (text: string) => string
): ProducedJson | null {
  if (produced?.dispatch === undefined) {
    return produced
  }
  const dispatch: Record<string, unknown> = { ...produced.dispatch }
  if (typeof dispatch.goal === 'string') {
    dispatch.goal = mask(dispatch.goal)
  }
  const acceptance = dispatch.acceptance
  if (isAcceptance(acceptance)) {
    dispatch.acceptance = { ...acceptance, criteria: acceptance.criteria.map(mask) }
  }
  return { ...produced, dispatch: dispatch as unknown as ProducedJson['dispatch'] }
}

function isAcceptance(value: unknown): value is { criteria: string[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { criteria?: unknown }).criteria) &&
    (value as { criteria: unknown[] }).criteria.every((criterion) => typeof criterion === 'string')
  )
}

/** 'matched' while the stored snapshot still hashes to the stored digest, 'mismatched' otherwise. */
export function verifySnapshot(
  decision: Pick<StewardDecision, 'snapshotJson' | 'snapshotDigest'>
): 'matched' | 'mismatched' {
  return snapshotDigestOf(decision.snapshotJson) === decision.snapshotDigest
    ? 'matched'
    : 'mismatched'
}

/** One decision on the human listing: what it decided, about what, and why. */
export function formatDecisionLine(view: DecisionView): string {
  return [
    String(view.id),
    formatTimestamp(view.at),
    view.stage,
    view.rule,
    view.verdict.kind,
    `task ${view.taskId ?? '-'}`,
    `project ${view.projectId}`,
    `trigger ${view.triggerId}`,
    `reason ${view.verdict.reason || '-'}`
  ].join('  ')
}

export function formatDecisions(views: readonly DecisionView[], ledgerPath: string): string {
  return views.length === 0
    ? `No steward decisions recorded.\nledger: ${ledgerPath}`
    : [...views.map(formatDecisionLine), `ledger: ${ledgerPath}`].join('\n')
}

/** `--verify` for a human: the verdict on the digest, then the snapshot exactly as it was stored. */
export function formatVerifyReport(
  decision: StewardDecision,
  digest: 'matched' | 'mismatched',
  ledgerPath: string
): string {
  return [
    `decision ${String(decision.id)}  ${digest}`,
    `  recomputed digest ${snapshotDigestOf(decision.snapshotJson)}`,
    `  recorded digest   ${decision.snapshotDigest}`,
    '  snapshot:',
    decision.snapshotJson,
    `ledger: ${ledgerPath}`
  ].join('\n')
}

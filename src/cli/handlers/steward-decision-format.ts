import { snapshotDigestOf } from '../../shared/steward-m3-digest'
import type { StewardDecision } from '../../shared/steward-m3-types'
import type { StewardDecisionView } from '../../shared/steward-view-types'
import { formatTimestamp } from './steward-ledger-format'

/**
 * The output layer of `steward ledger decisions`: what a decision looks like when it is printed.
 *
 * Design §5: masking happens in one place, `shared/steward-decision-view.ts`, so the terminal and
 * the steward screen read one rule; this file only says how the masked view is printed. The digest
 * itself comes from `snapshotDigestOf` in `shared/steward-m3-digest.ts`: imported, never
 * re-implemented.
 */

// The view and its masking are shared with the renderer: re-exported so CLI callers keep one import.
export {
  ALLOWED_PRODUCED_PATHS,
  SENSITIVE_PLACEHOLDER,
  toDecisionView
} from '../../shared/steward-decision-view'

/** One decision as the CLI prints it: the recorded facts, with the recorded text masked. */
export type DecisionView = StewardDecisionView

/** The first line of every `--verify` report: the snapshot below it is printed unmasked. */
export const UNMASKED_SNAPSHOT_NOTICE = '⚠ 以下为未脱敏快照（用于复算，请勿外传）'

/** Why a snapshot did not verify. `null` with `matched: true` — a match has nothing to explain. */
export type SnapshotMismatchReason = 'content-changed' | 'missing-digest' | 'malformed-digest'

/**
 * The outcome of recomputing a decision's digest. A mismatch says why, because "the snapshot was
 * edited" and "the ledger holds no usable digest to compare against" call for different next steps.
 */
export type SnapshotVerdict = {
  matched: boolean
  reason: SnapshotMismatchReason | null
}

/** The digest the router writes: sha256, hex, 64 characters. */
const DIGEST_SHAPE = /^[0-9a-f]{64}$/i

/**
 * Recompute the snapshot's digest and compare it with the recorded one. A missing or malformed
 * recorded digest is reported as such rather than as a silent mismatch, and the comparison folds
 * case: a digest stored upper-cased still names the same bytes.
 */
export function verifySnapshot(
  decision: Pick<StewardDecision, 'snapshotJson' | 'snapshotDigest'>
): SnapshotVerdict {
  const stored: unknown = decision.snapshotDigest
  if (typeof stored !== 'string' || stored === '') {
    return { matched: false, reason: 'missing-digest' }
  }
  if (!DIGEST_SHAPE.test(stored)) {
    return { matched: false, reason: 'malformed-digest' }
  }
  const matched = snapshotDigestOf(decision.snapshotJson).toLowerCase() === stored.toLowerCase()
  return matched ? { matched: true, reason: null } : { matched: false, reason: 'content-changed' }
}

/** The one word scripts grep for. */
export function digestWord(verdict: SnapshotVerdict): 'matched' | 'mismatched' {
  return verdict.matched ? 'matched' : 'mismatched'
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

/**
 * `--verify` for a human: the unmasked-snapshot notice first (design §5 requires saying so), then
 * the verdict with its reason and the snapshot exactly as it was stored.
 */
export function formatVerifyReport(
  decision: StewardDecision,
  verdict: SnapshotVerdict,
  ledgerPath: string,
  rules?: {
    matched: boolean | null
    reason: string | null
    recomputed?: { rule: string; kind: string }
  }
): string {
  const lines = [
    UNMASKED_SNAPSHOT_NOTICE,
    `decision ${String(decision.id)}  ${digestWord(verdict)}  ${verdict.reason ?? 'digest-match'}`,
    `  recomputed digest ${snapshotDigestOf(decision.snapshotJson)}`,
    `  recorded digest   ${decision.snapshotDigest}`
  ]
  if (rules !== undefined) {
    // The line a person reads to know whether the judgement itself holds — the digest only proves
    // the snapshot was not edited (M4 C-M4-24).
    const verdictWord =
      rules.matched === null
        ? 'not rejudged'
        : rules.matched
          ? 'rule-match'
          : (rules.reason ?? 'rule-mismatch')
    const expected =
      rules.recomputed === undefined
        ? ''
        : `  rejudged rule ${rules.recomputed.rule} / ${rules.recomputed.kind}`
    lines.push(
      `  rules v${String(decision.ruleVersion)}  ${
        rules.matched === null ? 'unverifiable' : rules.matched ? 'matched' : 'mismatched'
      }  ${verdictWord}${expected === '' ? '' : `\n${expected}`}`
    )
  }
  lines.push('  snapshot:', decision.snapshotJson, `ledger: ${ledgerPath}`)
  return lines.join('\n')
}

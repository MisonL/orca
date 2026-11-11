import { snapshotDigestOf } from '../../shared/steward-m3-digest'
import type { ProducedJson, StewardDecision } from '../../shared/steward-m3-types'
import { formatTimestamp } from './steward-ledger-format'

/**
 * The output layer of `steward ledger decisions`: what a decision looks like when it is printed.
 *
 * Design §5: masking happens here and only here. The ledger keeps `message`, `reason`, the dispatch
 * goal and the acceptance criteria verbatim, and `--verify` digests them verbatim too — so none of
 * the masking below may creep into what is stored or what is hashed. The digest itself comes from
 * `snapshotDigestOf` in `shared/steward-m3-digest.ts`: imported, never re-implemented.
 */

/** What stands in for a recorded text when it is not printed. */
export const SENSITIVE_PLACEHOLDER = '…（含提示词，已隐藏）'

/** The first line of every `--verify` report: the snapshot below it is printed unmasked. */
export const UNMASKED_SNAPSHOT_NOTICE = '⚠ 以下为未脱敏快照（用于复算，请勿外传）'

/**
 * The `produced` paths that are facts rather than recorded text: ids, enum values, the dispatch's
 * agent, worktree and `readonly` flag, and the permission actually in force. A path is matched
 * exactly, so a fact under `dispatch` (its permission included) is kept while a sibling — or a path
 * nobody anticipated — is masked. Arrays normalize to `a[]`.
 */
export const ALLOWED_PRODUCED_PATHS: readonly string[] = [
  'dispatch.agent',
  'dispatch.worktreeId',
  'dispatch.runId',
  'dispatch.taskId',
  'dispatch.readonly',
  'dispatch.permission.requested',
  'dispatch.permission.effective',
  'dispatch.permission.enforced',
  'outcome',
  'escalation.kind',
  'escalation.projectEventId',
  // Which task a decision was about and which queue position it took out. For a tick the decision's
  // own `taskId` column is null, so these are the only place the subject is recorded — and §5 keeps
  // recorded facts visible while masking recorded text.
  'taskId',
  'consumedQueue',
  // A queued attempt's predecessor: a run id, not recorded text.
  'attemptOf'
]

const ALLOWED_PRODUCED_PATH_SET: ReadonlySet<string> = new Set(ALLOWED_PRODUCED_PATHS)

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
    produced: includeSensitive
      ? decision.produced
      : (maskStringLeaves(decision.produced, '') as ProducedJson | null),
    ruleVersion: decision.ruleVersion,
    snapshotDigest: decision.snapshotDigest
  }
}

/** An empty text stays empty: there is nothing to hide, and an empty reason means "no reason". */
function mask(text: string): string {
  return text === '' ? '' : SENSITIVE_PLACEHOLDER
}

/**
 * `value` with every string leaf masked unless its full path is an allowed fact. The path is judged,
 * not the leaf's own key: `dispatch.agent` is a fact while any other `agent` is not, and
 * `dispatch.permission.effective` is kept while its siblings' strings are not. Arrays extend the
 * path with `[]`, so an element of `acceptance.criteria` is `acceptance.criteria[]` — never matched,
 * hence masked. Booleans and numbers (`readonly`, `enforced`, `projectEventId`) pass untouched:
 * they are not text and cannot carry a prompt.
 */
function maskStringLeaves(value: unknown, path: string): unknown {
  if (typeof value === 'string') {
    return ALLOWED_PRODUCED_PATH_SET.has(path) ? value : mask(value)
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskStringLeaves(item, `${path}[]`))
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [
        childKey,
        maskStringLeaves(child, path === '' ? childKey : `${path}.${childKey}`)
      ])
    )
  }
  return value
}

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
  ledgerPath: string
): string {
  return [
    UNMASKED_SNAPSHOT_NOTICE,
    `decision ${String(decision.id)}  ${digestWord(verdict)}  ${verdict.reason ?? 'digest-match'}`,
    `  recomputed digest ${snapshotDigestOf(decision.snapshotJson)}`,
    `  recorded digest   ${decision.snapshotDigest}`,
    '  snapshot:',
    decision.snapshotJson,
    `ledger: ${ledgerPath}`
  ].join('\n')
}

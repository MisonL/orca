import type { ProducedJson, StewardDecision } from './steward-m3-types'
import type { StewardDecisionView } from './steward-view-types'

/**
 * A decision as a person-facing output layer reads it (design §5): the recorded facts, with the
 * recorded text masked unless the caller opts in. It lives in `shared` because two consumers read
 * the same rule — the CLI prints it, and the steward IPC hands it to the renderer — and masking
 * must be one implementation, never two.
 *
 * The ledger keeps `message`, `reason`, the dispatch goal and the acceptance criteria verbatim, and
 * `--verify` digests them verbatim too — so none of the masking below may creep into what is stored
 * or what is hashed. Nothing here prints; the CLI's wording and `--verify` stay in its own module.
 */

/** What stands in for a recorded text when it is not printed. */
export const SENSITIVE_PLACEHOLDER = '…（含提示词，已隐藏）'

/**
 * The reason a vetoed rule is escalated with (`evaluate.ts`). It is a fact about the judgement, not
 * recorded text, so the view carries it as `vetoed` even when the reason itself is masked.
 */
export const VETO_PREFIX = 'a person vetoed the '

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
  // A queued attempt's predecessor and its next-eligible time: a run id and a timestamp, not text.
  'attemptOf',
  'retryAt'
]

const ALLOWED_PRODUCED_PATH_SET: ReadonlySet<string> = new Set(ALLOWED_PRODUCED_PATHS)

/** One decision as the CLI prints it: the recorded facts, with the recorded text masked. */
export type DecisionView = StewardDecisionView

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
    // Computed from the recorded reason, before masking: the view's reason is a placeholder by
    // default, and the log still has to know a veto happened.
    vetoed: decision.verdict.reason.startsWith(VETO_PREFIX),
    // Likewise a fact: the key is an allowed path, its value is an id.
    escalated: decision.produced?.escalation !== undefined,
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

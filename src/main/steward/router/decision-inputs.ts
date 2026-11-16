/**
 * What a decision records so `--verify` can rejudge it (M4 design C-M4-24).
 *
 * `snapshotJson` alone is not enough: `evaluate(snapshot, trigger, draft)` takes three inputs, and the
 * same snapshot paired with a `message` trigger, a `tick` trigger or no draft at all reaches three
 * different verdicts. The v8 ledger kept only `inputJson` (`{message, runIds, taskIds}`), which is
 * why an old row cannot be rejudged — it says what the trigger mentioned, not what kind it was.
 *
 * Three inputs are therefore recorded:
 * - `triggerJson`: the trigger exactly as the judgement saw it.
 * - `draftJson`: the plan, or the literal `null` — "no plan" is an input, not a missing value.
 * - `draftDigest`: `sha256` of the canonical form, so a draft edited in place is visible without
 *   comparing the whole plan.
 *
 * The judgement itself needs no new column: it is the recorded `rule`/`verdictKind`, except where an
 * action deliberately rewrote it — a deferred dispatch records `admission-deferred`, an unjudged
 * repair records `escalate-ambiguous`. Those conclusions carry the pre-rewrite answer in
 * `produced.actionRewrite`, which is what `--verify` compares against instead.
 */
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { snapshotDigestOf } from '../../../shared/steward-m3-digest'
import type { DraftPlan } from './rules'
import { canonicalJson } from './rules'

/** One decision's judgement inputs, as the columns `steward_decisions` gained in v9. */
export type DecisionInputs = {
  /** The trigger as judged; `null` only for a row written before v9 existed. */
  triggerJson: string | null
  /** The plan as judged, serialized; the string `'null'` when the judgement had none. */
  draftJson: string | null
  /** `sha256` of `draftJson`, so a draft edited in place is visible on its own. */
  draftDigest: string | null
}

export function serializeDecisionInputs(input: {
  trigger: RouterTrigger | null
  draft: DraftPlan | null
}): DecisionInputs {
  if (input.trigger === null) {
    // No trigger means no inputs at all: a half-filled row would claim rejudgeability it lacks.
    return { triggerJson: null, draftJson: null, draftDigest: null }
  }
  const draftJson = canonicalJson(input.draft)
  return {
    triggerJson: canonicalJson(input.trigger),
    draftJson,
    draftDigest: snapshotDigestOf(draftJson)
  }
}

/** The triggers and drafts a row holds, or `null` when it predates v9 (or holds nonsense). */
export function readDecisionInputs(row: {
  triggerJson: string | null
  draftJson: string | null
}): { trigger: RouterTrigger; draft: DraftPlan | null } | null {
  if (row.triggerJson === null || row.draftJson === null) {
    return null
  }
  try {
    const trigger: unknown = JSON.parse(row.triggerJson)
    const draft: unknown = JSON.parse(row.draftJson)
    return {
      trigger: trigger as RouterTrigger,
      draft: draft as DraftPlan | null
    }
  } catch {
    // A row that will not parse is not rejudgeable, which is the same answer as a row without the
    // columns: `legacy-unverifiable`, never a match.
    return null
  }
}

/** Whether the stored draft digest still describes the stored draft. */
export function draftIntact(row: {
  draftJson: string | null
  draftDigest: string | null
}): boolean {
  if (row.draftJson === null || row.draftDigest === null) {
    return false
  }
  return snapshotDigestOf(row.draftJson) === row.draftDigest
}

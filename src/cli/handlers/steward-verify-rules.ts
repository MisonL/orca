/**
 * `--verify`'s real question (M4 design C-M4-24): not "do the stored bytes still hash to the stored
 * digest" but "would the rule table that judged this decision reach the same verdict again".
 *
 * Two facts make that question answerable at all, and both are new in v9:
 * - the inputs the judgement saw (`triggerJson`, `draftJson`), because `evaluate` takes three and the
 *   snapshot alone leaves the trigger and the plan free;
 * - a frozen copy of the rule code per version (`ruleset-v1-*`), because a rule's meaning changes and
 *   today's table is not the one that ran.
 *
 * A row written before v9 has neither, and the honest answer for it is `legacy-unverifiable` — never
 * `matched`. A decision whose action replaced the rule's verdict (`produced.actionRewrite`) is
 * compared against the pre-rewrite answer, and the rewrite itself is checked against the two shapes
 * that exist; anything else is `rewrite-invalid` rather than a silent pass.
 */
import type { StewardDecision } from '../../../shared/steward-m3-types'
import { verifySnapshot } from './steward-decision-format'
import { draftIntact, readDecisionInputs } from '../../main/steward/router/decision-inputs'
import { RULESET_VERSIONS, type RulesetVersion } from '../../main/steward/router/ruleset-versions'
import type { RouterSnapshot } from '../../main/steward/router/rules'

export type VerifyRulesReason =
  | 'content-changed'
  | 'rule-changed'
  | 'verdict-changed'
  | 'rewrite-invalid'
  | 'legacy-unverifiable'

/**
 * `matched: null` is a third answer, and it is the important one: **not rejudgeable**. A row written
 * before v9 has no recorded trigger or plan, so the rule table cannot be asked about it at all. That
 * is neither a pass (nothing was checked) nor a failure (nothing was shown to be wrong), and folding
 * it into either would lie — so the exit code treats it as "no mismatch found", and the report says
 * plainly that the rules were not rejudged.
 */
export type VerifyRulesResult =
  | { matched: true; reason: null; recomputed: { rule: string; kind: string } }
  | {
      matched: false
      reason: Exclude<VerifyRulesReason, 'legacy-unverifiable'>
      recomputed: { rule: string; kind: string }
    }
  | { matched: null; reason: 'legacy-unverifiable'; detail: string }

/**
 * Which conclusion a rewrite is allowed to replace. The two rewrites the loop makes, and nothing
 * else: a deferred dispatch (`admission-deferred`) replaces a dispatch, and an unjudged report
 * (`escalate-ambiguous`) replaces a settlement or a dispatch. A row claiming any other rewrite is
 * reported instead of accepted.
 */
const LEGAL_REWRITES: Record<string, readonly string[]> = {
  'admission-deferred/defer': ['dispatch', 'retry', 'defer'],
  'escalate-ambiguous/escalate': ['accept', 'dispatch', 'retry', 'escalate']
}

export function verifyRules(decision: StewardDecision): VerifyRulesResult {
  // The digest check still runs first: a snapshot edited in place is tampering whatever the rules
  // would say about it, and saying so directly is clearer than a downstream `rule-changed`.
  const digest = verifySnapshot(decision)
  if (!digest.matched) {
    return { matched: false, reason: 'content-changed' }
  }
  const inputs = readDecisionInputs(decision)
  if (inputs === null) {
    return {
      matched: null,
      reason: 'legacy-unverifiable',
      detail: 'the decision recorded no trigger or plan, so the rules cannot be rejudged'
    }
  }
  if (!draftIntact(decision)) {
    return { matched: false, reason: 'content-changed' }
  }
  const ruleset = RULESET_VERSIONS[decision.ruleVersion as RulesetVersion]
  if (ruleset === undefined) {
    return {
      matched: null,
      reason: 'legacy-unverifiable',
      detail: `this build carries no v${String(decision.ruleVersion)} rule table`
    }
  }
  let snapshot: RouterSnapshot
  try {
    snapshot = JSON.parse(decision.snapshotJson) as RouterSnapshot
  } catch {
    // An unparsable snapshot cannot be rejudged; the digest check above already reported whether the
    // bytes were edited, so this is a real mismatch rather than a "cannot tell".
    return { matched: false, reason: 'content-changed', recomputed: { rule: '', kind: '' } }
  }
  const recomputed = ruleset.judge({ snapshot, trigger: inputs.trigger, draft: inputs.draft })
  const rewrite = decision.produced?.actionRewrite
  if (rewrite === undefined) {
    return compare(decision, recomputed)
  }
  // A rewritten conclusion: the rule's answer lives in the marker, and the conclusion that replaced
  // it must be one of the shapes a rewrite produces.
  const allowed = LEGAL_REWRITES[`${decision.rule}/${decision.verdict.kind}`]
  if (allowed === undefined || !allowed.includes(rewrite.kind)) {
    return { matched: false, reason: 'rewrite-invalid', recomputed }
  }
  if (rewrite.rule !== recomputed.rule) {
    return { matched: false, reason: 'rule-changed', recomputed }
  }
  if (rewrite.kind !== recomputed.kind) {
    return { matched: false, reason: 'verdict-changed', recomputed }
  }
  return { matched: true, reason: null, recomputed }
}

function compare(
  decision: StewardDecision,
  recomputed: { rule: string; kind: string }
): VerifyRulesResult {
  if (decision.rule !== recomputed.rule) {
    return { matched: false, reason: 'rule-changed', recomputed }
  }
  if (decision.verdict.kind !== recomputed.kind) {
    return { matched: false, reason: 'verdict-changed', recomputed }
  }
  return { matched: true, reason: null, recomputed }
}

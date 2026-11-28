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
import type { StewardDecision } from '../../shared/steward-m3-types'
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
      /**
       * Absent when nothing was rejudged (a digest or input mismatch caught before the rule table
       * ran): the report then prints no "rejudged rule" line, which is the honest answer.
       */
      recomputed?: { rule: string; kind: string }
    }
  | { matched: null; reason: 'legacy-unverifiable'; detail: string }

/**
 * Which conclusion a rewrite is allowed to replace: the pre-rewrite rule answer, and the conclusion
 * that replaced it. Each pair is one path the loop actually takes, so a row claiming a pair the loop
 * cannot produce (`dispatch-task` "rewritten" into `budget-stop`, say) is reported rather than
 * excused. Keep this table in step with every `Conclusion.ruleJudgement` / `Claim.judgement` site:
 *  - a deferred dispatch is recorded `admission-deferred` over whatever the rule wanted (dispatch,
 *    retry, or a deferral it already was);
 *  - an unjudged report or an unexpected failure is recorded `escalate-ambiguous` over whatever the
 *    rule had reached;
 *  - the replacement after a refused report is recorded `retry-run` over the `accept-report` that
 *    refused it.
 */
const LEGAL_REWRITES: readonly (readonly [rewrite: string, conclusion: string])[] = [
  ['dispatch-task/dispatch', 'admission-deferred/defer'],
  ['retry-run/retry', 'admission-deferred/defer'],
  ['admission-deferred/defer', 'admission-deferred/defer'],
  ['accept-report/accept', 'retry-run/retry'],
  ['accept-report/accept', 'escalate-ambiguous/escalate'],
  ['accept-report/accept', 'accept-report/accept'],
  ['dispatch-task/dispatch', 'escalate-ambiguous/escalate'],
  ['retry-run/retry', 'escalate-ambiguous/escalate'],
  ['escalate-ambiguous/escalate', 'escalate-ambiguous/escalate'],
  // M4 §5.1: an event whose object turned out to be claimed when its dispatch ran is recorded as a
  // merge, not as the dispatch the rule named.
  ['external-task/dispatch', 'external-task/wait'],
  ['wait/wait', 'external-task/wait'],
  // A retry that lost the claim is refused with a card: the rule still judged a retry, and what was
  // recorded is that refusal (NSF-4).
  ['retry-run/retry', 'retry-run/escalate']
]

/**
 * Whether the conclusion's `produced` carries the evidence that this rewrite really happened, not
 * just the markers that say so. A deferred dispatch leaves a queue position (its task and retry
 * time); an escalation leaves the card it wrote; a merge leaves the object identity and the task it
 * joined (§5.1). A row with the markers and none of that is a rewrite nobody could have recorded,
 * and `--verify` says so.
 */
function rewriteHasEvidence(decision: StewardDecision): boolean {
  const produced = decision.produced
  if (produced === undefined || produced === null) {
    return false
  }
  if (decision.rule === 'admission-deferred') {
    return typeof produced.taskId === 'string' && 'retryAt' in produced
  }
  if (decision.rule === 'escalate-ambiguous') {
    return 'escalation' in produced
  }
  if (decision.rule === 'external-task') {
    return typeof produced.merged?.originKey === 'string'
  }
  // Every other rewrite into an escalation (a refused retry over its own judgement, most of all) left
  // the card it wrote; one without it is a relabelling nobody could have recorded.
  if (decision.verdict.kind === 'escalate') {
    return 'escalation' in produced
  }
  return true
}

export function verifyRules(decision: StewardDecision): VerifyRulesResult {
  // The digest check still runs first: a snapshot edited in place is tampering whatever the rules
  // would say about it, and saying so directly is clearer than a downstream `rule-changed`.
  const digest = verifySnapshot(decision)
  if (!digest.matched) {
    return { matched: false, reason: 'content-changed' }
  }
  const inputs = readDecisionInputs(decision)
  if (inputs.kind === 'absent') {
    return {
      matched: null,
      reason: 'legacy-unverifiable',
      detail: 'the decision recorded no trigger or plan, so the rules cannot be rejudged'
    }
  }
  if (inputs.kind === 'corrupt') {
    // The row says it has inputs and they do not parse. That is a damaged row, not an old one, and
    // reporting it as "legacy" would let a hand-edited draft or trigger pass as merely unverifiable.
    return { matched: false, reason: 'content-changed' }
  }
  // The digest check comes BEFORE the ruleset lookup: a row whose draft no longer matches its own
  // digest was edited, whatever version number it carries.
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
    // An unparsable snapshot cannot be rejudged; the digest above already reported whether the bytes
    // were edited, so this is a real mismatch rather than a "cannot tell".
    return { matched: false, reason: 'content-changed' }
  }
  const recomputed = ruleset.judge({ snapshot, trigger: inputs.trigger, draft: inputs.draft })
  const rewrite = decision.produced?.actionRewrite
  if (rewrite === undefined) {
    return compare(decision, recomputed)
  }
  // A rewritten conclusion: the rule's answer lives in the marker, the marker must pair with the
  // conclusion it replaced, and the row must carry the evidence that the rewrite actually happened.
  const pair = pairKey(rewrite)
  if (
    !LEGAL_REWRITES.some(
      ([from, to]) => from === pair && to === `${decision.rule}/${decision.verdict.kind}`
    ) ||
    !rewriteHasEvidence(decision)
  ) {
    return { matched: false, reason: 'rewrite-invalid', recomputed }
  }
  if (rewrite.rule !== recomputed.rule || rewrite.kind !== recomputed.kind) {
    return {
      matched: false,
      reason: rewrite.rule !== recomputed.rule ? 'rule-changed' : 'verdict-changed',
      recomputed
    }
  }
  return { matched: true, reason: null, recomputed }
}

function pairKey(judgement: { rule: string; kind: string }): string {
  return `${judgement.rule}/${judgement.kind}`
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

/**
 * The rule-table versions `--verify` recomputes with (M4 design C-M4-24, user ruling of
 * 2026-11-15).
 *
 * The problem this exists for: `--verify` used to compare only the snapshot's digest, so changing a
 * decision's `rule` or verdict while leaving the snapshot alone still verified. Recomputing with
 * *today's* table does not fix that either — `evaluate` needs the trigger and the draft, and a rule's
 * meaning changes over time. So each version is a **frozen copy of the rule code itself** (its own
 * `applies`/`decide` functions, helpers and constants, in `ruleset-v1-*`); a meaning change is a new
 * version, never an edit to an old one. The test in `ruleset-versions.test.ts` hashes the frozen
 * source, so editing a frozen file is a failure even when the change is small enough to escape review.
 *
 * Only the **rule judgement** is recomputed: the actions that may rewrite a verdict after the fact
 * (`admission-deferred` from a deferred dispatch, `escalate-ambiguous` from an unjudged repair) are
 * checked separately, against the `ruleJudgement` the decision recorded at write time. A decision
 * without those inputs (every row written before v9) is `legacy-unverifiable` — honestly, not
 * `matched`.
 */
import type { RouterTrigger, RouterVerdictKind } from '../../../shared/steward-m3-types'
import { judgeV1 } from './ruleset-v1-evaluate'
import type { DraftPlan } from './ruleset-v1-rules'
import { evaluateV2 } from './ruleset-v2-evaluate'
import { evaluate } from './evaluate'
import type { RouterSnapshot } from './rules'
import { canonicalJson } from './rules'

export type RulesetVersion = 1 | 2 | 3

/** Which version this build judges with — the value new decisions record. */
export const CURRENT_RULESET_VERSION: RulesetVersion = 3

export type RuleVerdict = { rule: string; kind: RouterVerdictKind }

export type JudgeInput = {
  snapshot: RouterSnapshot
  trigger: RouterTrigger
  draft: DraftPlan | null
}

/** One version's pure judgement, reduced to the two facts `--verify` compares. */
export type RuleJudgement = {
  rule: string
  kind: RouterVerdictKind
}

function judgementOf(verdict: RuleVerdict): RuleJudgement {
  return { rule: verdict.rule, kind: verdict.kind }
}

function judgeV2(input: JudgeInput): RuleJudgement {
  return judgementOf(evaluateV2(input.snapshot, input.trigger, input.draft))
}

function judgeV3(input: JudgeInput): RuleJudgement {
  return judgementOf(evaluate(input.snapshot, input.trigger, input.draft))
}

export type RulesetEntry = {
  version: RulesetVersion
  /** The whole judgement for this version, including its own veto downgrade. */
  judge: (input: JudgeInput) => RuleJudgement
}

/**
 * Version to judgement, and nothing else. The table itself is not re-exported here: each version's
 * code lives in its own module and is hashed there, so this file has no second copy to drift.
 */
export const RULESET_VERSIONS: Record<RulesetVersion, RulesetEntry> = {
  1: { version: 1, judge: judgeV1 as (input: JudgeInput) => RuleJudgement },
  2: { version: 2, judge: judgeV2 },
  3: { version: 3, judge: judgeV3 }
}

/**
 * The current version's answer for one input, reduced to its two facts. Used where the loop settles a
 * claim it never judged (a dispatch that already produced its run, a run that never started): the
 * conclusion is not the rule's verdict, so the rule's own answer must be recorded beside it.
 */
export function judgeNow(input: JudgeInput): RuleJudgement {
  return RULESET_VERSIONS[CURRENT_RULESET_VERSION].judge(input)
}

/** The canonical form a decision stores its pre-rewrite judgment in. */
export function judgementJsonOf(judgement: RuleJudgement): string {
  return canonicalJson(judgement)
}

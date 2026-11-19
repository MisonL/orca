/**
 * The four acceptances C-M4-24 names, each with the mutation that turns it red written beside it:
 *
 * 1. **No echo**: change a decision's `rule` to another *legal* value and leave everything else —
 *    `--verify` must report `rule-changed`. Mutation: have `verifyRules` compare only the snapshot
 *    digest; the test turns red because an edited rule verifies.
 * 2. **Inputs are the recorded ones**: the same snapshot with a `message` trigger and with a `tick`
 *    trigger rejudges differently. Mutation: rebuild the trigger (a message) instead of reading it;
 *    both then agree and the test turns red.
 * 3. **A rewrite is legitimate and checked**: an `admission-deferred` row verifies against its
 *    pre-rewrite answer; erase `produced.actionRewrite` and it fails. Mutation: stop consulting the
 *    marker; the erased-rewrite case then matches the rewritten conclusion and the test turns red.
 * 4. **Old rows degrade honestly**: a v8 row (no inputs) is `legacy-unverifiable` with
 *    `matched: null`, never `matched: true`. Mutation: return `matched: true` for a row without
 *    inputs; the test turns red.
 */
import { describe, expect, it } from 'vitest'
import type { StewardDecision } from '../../shared/steward-m3-types'
import { snapshotDigestOf } from '../../shared/steward-m3-digest'
import { serializeDecisionInputs } from '../../main/steward/router/decision-inputs'
import { canonicalJson } from '../../main/steward/router/rules'
import {
  draftPlan,
  endedRun,
  externalTrigger,
  passingEvidence,
  messageTrigger,
  routedSnapshot,
  runEndedTrigger,
  tickTrigger
} from '../../main/steward/router/evaluate.test-support'
import { verifyRules } from './steward-verify-rules'

/** A decision as the v9 router writes one: inputs recorded, conclusion as judged. */
function decision(over: Partial<StewardDecision> = {}): StewardDecision {
  const snapshot = routedSnapshot()
  const trigger = messageTrigger()
  const draft = draftPlan()
  const snapshotJson = canonicalJson(snapshot)
  const inputs = serializeDecisionInputs({ trigger, draft })
  return {
    id: 7,
    at: 1_700_000_000_000,
    projectId: 'p1',
    taskId: 't1',
    runId: null,
    triggerId: trigger.id,
    stage: 'applied',
    rule: 'dispatch-task',
    verdict: { kind: 'dispatch', reason: 'the message carries observable acceptance criteria' },
    input: { message: 'fix the build', runIds: [], taskIds: [] },
    produced: null,
    snapshotJson,
    snapshotDigest: snapshotDigestOf(snapshotJson),
    ruleVersion: 2,
    ...inputs,
    ...over
  }
}

describe('verifyRules', () => {
  it('matches an honest decision', () => {
    expect(verifyRules(decision()).matched).toBe(true)
  })

  it('1. reports a rule changed to another legal value', () => {
    // Mutation: compare only the digest — this edited row then reports `matched`.
    const result = verifyRules(decision({ rule: 'retry-run' }))
    expect(result).toMatchObject({ matched: false, reason: 'rule-changed' })
  })

  it('1b. distinguishes a changed verdict from a changed rule', () => {
    const result = verifyRules(decision({ verdict: { kind: 'wait', reason: 'edited' } }))
    expect(result).toMatchObject({ matched: false, reason: 'verdict-changed' })
  })

  it('2. rejudges with the recorded trigger, not a default one', () => {
    // The same snapshot, judged with a tick: there is nothing queued, so the rule table says `wait`.
    // A decision that recorded that conclusion must verify as `wait` — and must NOT verify as the
    // dispatch a message trigger would have produced.
    const snapshot = routedSnapshot()
    const snapshotJson = canonicalJson(snapshot)
    const inputs = serializeDecisionInputs({ trigger: tickTrigger(), draft: draftPlan() })
    const tickDecision: StewardDecision = {
      ...decision(),
      triggerId: tickTrigger().id,
      rule: 'wait',
      verdict: { kind: 'wait', reason: 'nothing to settle, dispatch or defer yet' },
      snapshotJson,
      snapshotDigest: snapshotDigestOf(snapshotJson),
      ...inputs
    }
    expect(verifyRules(tickDecision).matched).toBe(true)
    // Mutation: rebuild the trigger as a message; the tick row then rejudges to `dispatch-task`.
    const asMessage = verifyRules({
      ...tickDecision,
      ...serializeDecisionInputs({
        trigger: messageTrigger(),
        draft: draftPlan()
      })
    })
    expect(asMessage).toMatchObject({ matched: false, reason: 'rule-changed' })
  })

  it('2b. a draft edited in place is reported as content change', () => {
    const honest = decision()
    expect(verifyRules({ ...honest, draftDigest: 'f'.repeat(64) })).toMatchObject({
      matched: false,
      reason: 'content-changed'
    })
  })

  it('3. verifies a deferred dispatch against its pre-rewrite answer', () => {
    const deferred = decision({
      rule: 'admission-deferred',
      verdict: { kind: 'defer', reason: 'the host deferred the dispatch' },
      produced: {
        taskId: 't1',
        retryAt: 1,
        actionRewrite: { rule: 'dispatch-task', kind: 'dispatch' }
      }
    })
    expect(verifyRules(deferred).matched).toBe(true)
  })

  it('3b. erasing the rewrite marker turns a legitimate rewrite into a mismatch', () => {
    // Mutation: make `verifyRules` ignore `produced.actionRewrite` — the rewritten conclusion
    // (`admission-deferred`) is then compared with the rejudged `dispatch-task` and... the erased
    // case below would pass. The failing shape is the other one: the row still claims the rewrite in
    // `rule` but no longer carries the marker, so the rule's own answer disagrees.
    const erased = decision({
      rule: 'admission-deferred',
      verdict: { kind: 'defer', reason: 'the host deferred the dispatch' },
      produced: { taskId: 't1', retryAt: 1 }
    })
    expect(verifyRules(erased)).toMatchObject({ matched: false })
  })

  it('3c. an illegal rewrite shape is reported, not accepted', () => {
    const illegal = decision({
      rule: 'budget-stop',
      verdict: { kind: 'budget', reason: 'edited' },
      produced: { actionRewrite: { rule: 'dispatch-task', kind: 'dispatch' } }
    })
    expect(verifyRules(illegal)).toMatchObject({ matched: false })
  })

  it('3d. a legal rewrite whose recorded judgement disagrees is reported', () => {
    const tampered = decision({
      rule: 'admission-deferred',
      verdict: { kind: 'defer', reason: 'the host deferred the dispatch' },
      produced: { taskId: 't1', retryAt: 1, actionRewrite: { rule: 'retry-run', kind: 'retry' } }
    })
    expect(verifyRules(tampered)).toMatchObject({ matched: false, reason: 'rule-changed' })
  })

  it('4. a pre-v9 row is legacy-unverifiable, never matched', () => {
    // Mutation: answer `matched: true` when the inputs are missing — this row then reports a match
    // for a judgement nothing can recompute.
    const legacy = decision({ triggerJson: null, draftJson: null, draftDigest: null })
    // `matched: null` — not rejudgeable — which is a third answer, not a pass and not a mismatch.
    expect(verifyRules(legacy)).toMatchObject({ matched: null, reason: 'legacy-unverifiable' })
    expect(verifyRules(legacy).matched).not.toBe(true)
  })

  it('4b. an unknown rule version is legacy-unverifiable', () => {
    expect(verifyRules(decision({ ruleVersion: 9 }))).toMatchObject({
      matched: null,
      reason: 'legacy-unverifiable'
    })
  })

  // ---------------------------------------------------------------- codex round 1's findings, pinned

  it('a forged rewrite with no evidence behind it is reported, not excused', () => {
    // A plain dispatch relabelled `admission-deferred` and given a matching marker, with none of the
    // queue facts a real deferral records. Mutation: drop `rewriteHasEvidence`.
    const forged = decision({
      rule: 'admission-deferred',
      verdict: { kind: 'defer', reason: 'relabelled' },
      produced: { actionRewrite: { rule: 'dispatch-task', kind: 'dispatch' } }
    })
    expect(verifyRules(forged)).toMatchObject({ matched: false, reason: 'rewrite-invalid' })
  })

  it('verifies a merge against the external-task judgement that produced it', () => {
    const trigger = externalTrigger()
    if (trigger.kind !== 'external') {
      throw new Error('the fixture is an external trigger')
    }
    const snapshot = routedSnapshot({ originInFlight: false })
    const snapshotJson = canonicalJson(snapshot)
    const merge: StewardDecision = {
      ...decision(),
      triggerId: trigger.id,
      rule: 'external-task',
      verdict: { kind: 'wait', reason: 'the object is already being worked on' },
      produced: {
        merged: { originKey: trigger.originKey, taskId: 't1' },
        origin: { source: 'github', externalId: trigger.rawRef.externalId },
        actionRewrite: { rule: 'external-task', kind: 'dispatch' }
      },
      snapshotJson,
      snapshotDigest: snapshotDigestOf(snapshotJson),
      ...serializeDecisionInputs({ trigger, draft: draftPlan() })
    }
    // Mutation: drop the `external-task/dispatch → external-task/wait` pair from `LEGAL_REWRITES` (or
    // the `merged` evidence check) — a real merge then reads as `rewrite-invalid`.
    expect({ matched: verifyRules(merge).matched, reason: verifyRules(merge).reason }).toEqual({
      matched: true,
      reason: null
    })
    const noEvidence = { ...merge, produced: { actionRewrite: merge.produced?.actionRewrite } }
    expect(verifyRules(noEvidence as StewardDecision)).toMatchObject({
      matched: false,
      reason: 'rewrite-invalid'
    })
  })

  it('verifies a refused retry against the retry-run judgement that reached it', () => {
    const trigger = runEndedTrigger()
    const snapshot = routedSnapshot({ targetRun: endedRun() })
    const snapshotJson = canonicalJson(snapshot)
    const refused: StewardDecision = {
      ...decision(),
      triggerId: trigger.id,
      rule: 'retry-run',
      verdict: { kind: 'escalate', reason: 'the object now has another task working on it' },
      produced: {
        escalation: { projectEventId: 3, kind: 'router-error' },
        actionRewrite: { rule: 'retry-run', kind: 'retry' }
      },
      snapshotJson,
      snapshotDigest: snapshotDigestOf(snapshotJson),
      ...serializeDecisionInputs({ trigger, draft: null })
    }
    // Mutation: drop the `retry-run/retry → retry-run/escalate` pair — NSF-4's refusal reads invalid.
    expect(verifyRules(refused).matched).toBe(true)
    // ... and the card it wrote is what proves the refusal happened: a row claiming the rewrite with
    // no escalation behind it is a relabelling. Mutation: stop requiring `escalation` on an escalate
    // rewrite → this forged row verifies.
    const forged = {
      ...refused,
      produced: { actionRewrite: refused.produced?.actionRewrite }
    } as StewardDecision
    expect(verifyRules(forged)).toMatchObject({ matched: false, reason: 'rewrite-invalid' })
  })

  it('a corrupt input column is a damaged row, not a legacy one', () => {
    // Mutation: fold `corrupt` back into `absent` — this then reports `matched: null` and exits 0.
    const corrupt = decision({ draftJson: '{' })
    expect(verifyRules(corrupt)).toMatchObject({ matched: false, reason: 'content-changed' })
  })

  it('a row with a corrupt draft is caught before any rule version is consulted', () => {
    const corrupt = decision({ draftJson: '{', ruleVersion: 9 })
    expect(verifyRules(corrupt)).toMatchObject({ matched: false, reason: 'content-changed' })
  })

  it('on a refused report the rule says accept-report, and the retry-over-it row verifies', () => {
    // The one shape where a refused report's replacement is a match: the rule rejudges
    // `accept-report/accept`, and the row records that same pair rewritten into `retry-run/retry`.
    // Mutation: drop that pair from `LEGAL_REWRITES` — this becomes `rewrite-invalid`.
    const snapshot = routedSnapshot({ targetRun: endedRun(), evidence: passingEvidence() })
    const snapshotJson = canonicalJson(snapshot)
    const trigger = runEndedTrigger()
    const inputs = serializeDecisionInputs({ trigger, draft: null })
    const retry: StewardDecision = {
      ...decision(),
      triggerId: trigger.id,
      rule: 'retry-run',
      verdict: { kind: 'retry', reason: 'the rejected report is replaced by one more attempt' },
      produced: { actionRewrite: { rule: 'accept-report', kind: 'accept' } },
      snapshotJson,
      snapshotDigest: snapshotDigestOf(snapshotJson),
      ...inputs
    }
    const result = verifyRules(retry)
    expect({ matched: result.matched, reason: result.reason }).toEqual({
      matched: true,
      reason: null
    })
  })

  it('the retry-over-refusal pair is legal, and a rejudged dispatch over it is not', () => {
    // The loop records `accept-report/accept` replaced by `retry-run/retry` when a refused report's
    // replacement starts. With this fixture the rule rejudges `dispatch-task`, so the row is a real
    // mismatch — but it is a *mismatch*, not `rewrite-invalid` (the pair is one the loop can write).
    const retry = decision({
      rule: 'retry-run',
      verdict: { kind: 'retry', reason: 'the rejected report is replaced by one more attempt' },
      produced: { actionRewrite: { rule: 'accept-report', kind: 'accept' } }
    })
    expect(verifyRules(retry)).toMatchObject({ matched: false, reason: 'rule-changed' })
  })

  it('a snapshot edited in place is caught before the rules are asked', () => {
    const honest = decision()
    expect(verifyRules({ ...honest, snapshotJson: `${honest.snapshotJson} ` })).toMatchObject({
      matched: false,
      reason: 'content-changed'
    })
  })
})

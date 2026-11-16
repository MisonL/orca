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
  messageTrigger,
  routedSnapshot,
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

  it('a snapshot edited in place is caught before the rules are asked', () => {
    const honest = decision()
    expect(verifyRules({ ...honest, snapshotJson: `${honest.snapshotJson} ` })).toMatchObject({
      matched: false,
      reason: 'content-changed'
    })
  })
})

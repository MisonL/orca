import { describe, expect, it } from 'vitest'
import { isStewardRouterRule } from '../../../shared/steward-m3-types'
import SyncDatabase from '../../sqlite/sync-database'
import {
  OUTCOME,
  begin,
  claim,
  freshFileLedger,
  makeStore,
  seedRun,
  settle0
} from './store-router-fixtures.test-support'

// The M3 ledger writes: the decision claim and its settlement, overrides, run outcomes, and the
// composite writers that must commit several rows or none. `runSerializedWrite` refuses nested
// writes, so every "two things, one transaction" here is one store method calling private SQL
// helpers — a composite that nests fails with "overlapped another write".

describe('claimTrigger', () => {
  it('claims a trigger once and reports the existing stage on the second claim', () => {
    const s = makeStore()
    expect(claim(s)).toMatchObject({ claimed: true, stage: 'pending' })
    expect(claim(s)).toMatchObject({ claimed: false, stage: 'pending' })
    s.settleDecision(claim(s).id, {
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      reason: 'ok',
      producedJson: '{}',
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    expect(claim(s)).toMatchObject({ claimed: false, stage: 'applied' })
  })

  it('scopes the claim to the trigger id, so two projects tick independently', () => {
    const s = makeStore()
    const first = claim(s, 'tick:p1:1')
    const second = s.claimTrigger({
      projectId: 'p2',
      taskId: 't9',
      runId: 'r9',
      triggerId: 'tick:p2:1',
      inputJson: '{}'
    })

    expect(first.claimed).toBe(true)
    expect(second.claimed).toBe(true)
    expect(s.getDecision(second.id)).toMatchObject({ projectId: 'p2', taskId: 't9', runId: 'r9' })
  })

  it('reads the claim back with its input, and getDecision answers null for an unknown id', () => {
    const s = makeStore()
    const before = Date.now()
    const { id } = s.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'm1',
      inputJson: JSON.stringify({ message: 'ship it', runIds: [], taskIds: [] })
    })

    const decision = s.getDecision(id)
    expect(decision).toMatchObject({
      id,
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'm1',
      stage: 'pending',
      input: { message: 'ship it', runIds: [], taskIds: [] },
      produced: null
    })
    expect(decision?.at).toBeGreaterThanOrEqual(before)
    expect(decision?.at).toBeLessThanOrEqual(Date.now())
    expect(s.getDecision(id + 100)).toBeNull()
  })
})

describe('settleDecision', () => {
  it('refuses a rule outside the enum', () => {
    const s = makeStore()
    const { id } = claim(s)
    expect(() =>
      s.settleDecision(id, {
        rule: 'made-up' as never,
        verdictKind: 'wait',
        reason: '',
        producedJson: null,
        snapshotJson: '{}',
        snapshotDigest: 'd',
        ruleVersion: 1
      })
    ).toThrow(/rule/)
    // Refused before the write: the claim is still there to settle with a real rule.
    expect(s.getDecision(id)?.stage).toBe('pending')
  })

  it('refuses a verdict this build cannot read, and a decision id it does not hold', () => {
    const s = makeStore()
    const { id } = claim(s)

    expect(() => s.settleDecision(id, settle0({ verdictKind: 'maybe' as never }))).toThrow(
      /verdict/
    )
    expect(() => s.settleDecision(id + 100, settle0())).toThrow(/decision/)

    expect(s.getDecision(id)?.stage).toBe('pending')
  })

  it('stores the verdict, the caller-serialized input and the produced record', () => {
    const s = makeStore()
    const { id } = claim(s)
    const producedJson = JSON.stringify({
      dispatch: {
        runId: 'r1',
        taskId: 't1',
        goal: 'g',
        readonly: false,
        agent: 'claude',
        worktreeId: 'repo::/repo',
        permission: { requested: 'standard', effective: 'default', enforced: false }
      }
    })

    s.settleDecision(id, {
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      reason: 'goal is clear',
      producedJson,
      snapshotJson: '{"now":1}',
      snapshotDigest: 'abc',
      ruleVersion: 3
    })

    expect(s.getDecision(id)).toMatchObject({
      stage: 'applied',
      rule: 'dispatch-task',
      verdict: { kind: 'dispatch', reason: 'goal is clear' },
      produced: {
        dispatch: {
          runId: 'r1',
          taskId: 't1',
          goal: 'g',
          readonly: false,
          agent: 'claude',
          worktreeId: 'repo::/repo',
          permission: { requested: 'standard', effective: 'default', enforced: false }
        }
      },
      snapshotJson: '{"now":1}',
      snapshotDigest: 'abc',
      ruleVersion: 3
    })
  })
})

describe('answerPending', () => {
  it('answerPending writes the action, the handled mark, the decision and the outcome in one commit', () => {
    const s = makeStore()
    const { id } = claim(s)
    seedRun(s, 'r1')
    s.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'evidence-passed',
      dedupeKey: 'evidence:r1',
      payload: '{}',
      runId: 'r1'
    })
    const eventId = s.listProjectEvents('p1')[0].id
    s.answerPending({
      eventId,
      action: 'accept-output',
      decisionId: id,
      runId: 'r1',
      outcome: OUTCOME('accepted')
    })
    expect(s.getDecision(id)).toMatchObject({ stage: 'applied' })
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(true)
    expect(s.getOutcome('r1')?.outcome).toBe('accepted')
    // The answer itself is on the run: one human-action event naming the action.
    expect(
      s.listEvents('r1').map((event) => [event.kind, JSON.parse(event.payload).action])
    ).toEqual([['human-action', 'accept-output']])
  })

  it('records what a person\u2019s answer replaced, so --verify can rejudge it', () => {
    // Approving a card records `dispatch` where the router's card said `escalate`. That is a
    // deliberate rewrite; without a marker `--verify` reads it as tampering (codex round 1 #7).
    // Mutation: write the new kind without `actionRewrite` in `applyConclusion`.
    const s = makeStore()
    const { id } = claim(s)
    s.settleDecision(id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'a full-access project is never dispatched automatically',
      producedJson: null,
      snapshotJson: '{}',
      snapshotDigest: 'a'.repeat(64),
      ruleVersion: 1
    })
    s.appendProjectEvent('p1', 'decision-pending', '{}', 10)
    const eventId = s.listProjectEvents('p1').at(-1)?.id ?? 0
    const { runId } = begin(s, 2)
    s.answerPending({ eventId, action: 'approve-dispatch-once', decisionId: id, runId })
    const decision = s.getDecision(id)
    expect(decision?.verdict.kind).toBe('dispatch')
    expect(decision?.rule).toBe('escalate-ambiguous')
    // No produced record exists on this decision, so no marker can ride on one — the answer is kept
    // verbatim and `--verify` reports the change, which is the honest outcome for this shape.
    expect(decision?.produced).toBeNull()
  })

  it('a decision that produced something keeps a marker of the kind the answer replaced', () => {
    // Same rewrite, but on a decision that produced a card — the shape every real escalation has.
    // Mutation: drop `withRewriteMarker` from `applyConclusion` — the marker then never appears.
    const s = makeStore()
    const { id } = claim(s)
    s.settleDecision(id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'vetoed',
      producedJson: JSON.stringify({ escalation: { projectEventId: 1, kind: 'decision-pending' } }),
      snapshotJson: '{}',
      snapshotDigest: 'a'.repeat(64),
      ruleVersion: 1
    })
    s.appendProjectEvent('p1', 'decision-pending', '{}', 10)
    const eventId = s.listProjectEvents('p1').at(-1)?.id ?? 0
    const { runId } = begin(s, 2)
    s.answerPending({ eventId, action: 'approve-dispatch-once', decisionId: id, runId })
    expect(s.getDecision(id)?.produced).toMatchObject({
      escalation: { projectEventId: 1, kind: 'decision-pending' },
      actionRewrite: { rule: 'escalate-ambiguous', kind: 'escalate' }
    })
  })

  it('leaves one human-action event on the run, naming the action and what it targeted', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.appendProjectEvent('p1', 'decision-pending', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id
    const { runId } = begin(s, 2)

    s.answerPending({
      eventId,
      action: 'approve-dispatch-once',
      decisionId: id,
      runId,
      feedback: 'go'
    })

    expect(s.listEvents(runId).map((event) => [event.kind, JSON.parse(event.payload)])).toEqual([
      ['started', { decisionId: 2 }],
      [
        'human-action',
        { action: 'approve-dispatch-once', targetId: `event:${String(eventId)}`, feedback: 'go' }
      ]
    ])
    expect(s.getDecision(id)?.stage).toBe('applied')
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(true)
    // No outcome was asked for, and none is invented.
    expect(s.getOutcome(runId)).toBeNull()
  })

  it('marks the card handled when the action names no decision and no outcome', () => {
    const s = makeStore()
    s.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: 'failure:r1',
      payload: '{}'
    })
    const eventId = s.listProjectEvents('p1')[0].id

    s.answerPending({ eventId, action: 'acknowledge' })

    expect(s.listProjectEvents('p1')[0].handled).toBe(true)
    // Nothing else moved: there is no decision to settle and no run to write an event on.
    expect(s.listDecisions()).toEqual([])
    expect(s.listRuns()).toEqual([])
  })

  it('records no run event when the answer names no run, because the event table needs one', () => {
    const s = makeStore()
    s.appendProjectEvent('p1', 'stalled', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    s.answerPending({ eventId, action: 'acknowledge' })

    expect(s.listProjectEvents('p1')).toMatchObject([
      { id: eventId, kind: 'stalled', handled: true }
    ])
  })

  it('records the answer in the verdict kind and leaves the router’s rule and evidence untouched', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleDecision(id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'no acceptance criteria',
      producedJson: '{"escalation":{"projectEventId":1,"kind":"decision-pending"}}',
      snapshotJson: '{"now":1}',
      snapshotDigest: 'abc',
      ruleVersion: 2
    })
    seedRun(s, 'r1')
    s.appendProjectEvent('p1', 'decision-pending', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    s.answerPending({ eventId, action: 'accept-output', decisionId: id, runId: 'r1' })

    // A person answering does not rewrite how the router judged: `rule`, `reason`, `ruleVersion`
    // and the snapshot stay exactly as recorded; only the verdict kind carries the answer.
    expect(s.getDecision(id)).toMatchObject({
      stage: 'applied',
      rule: 'escalate-ambiguous',
      verdict: { kind: 'accept', reason: 'no acceptance criteria' },
      produced: { escalation: { projectEventId: 1, kind: 'decision-pending' } },
      snapshotJson: '{"now":1}',
      snapshotDigest: 'abc',
      ruleVersion: 2
    })
  })

  it('maps each deciding answer to its verdict kind', () => {
    const s = makeStore()
    seedRun(s, 'r1')
    const cases = [
      ['accept-output', 'accept'],
      ['redo-output', 'retry'],
      ['retry-once', 'retry'],
      ['approve-dispatch-once', 'dispatch'],
      ['reject-dispatch', 'escalate']
    ] as const

    for (const [action, kind] of cases) {
      const { id } = claim(s, `m-${action}`)
      s.appendProjectEvent('p1', 'decision-pending', '{}', 10)
      // The newest card: the ones the earlier iterations answered are spent, and a card is answered once.
      const eventId = s.listProjectEvents('p1').at(-1)?.id ?? 0
      s.answerPending({ eventId, action, decisionId: id, runId: 'r1' })
      expect([action, s.getDecision(id)?.verdict.kind]).toEqual([action, kind])
    }
  })

  it('leaves the recorded verdict alone for an answer that decides nothing (acknowledge)', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleDecision(id, {
      rule: 'budget-stop',
      verdictKind: 'budget',
      reason: '20 runs today',
      producedJson: null,
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    s.appendProjectEvent('p1', 'budget-stop', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    s.answerPending({ eventId, action: 'acknowledge', decisionId: id })

    expect(s.getDecision(id)).toMatchObject({
      stage: 'applied',
      rule: 'budget-stop',
      verdict: { kind: 'budget', reason: '20 runs today' }
    })
  })

  it('refuses a run the ledger does not hold before it marks the card, so the card is not lost', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.appendProjectEvent('p1', 'evidence-passed', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    expect(() =>
      s.answerPending({ eventId, action: 'accept-output', decisionId: id, runId: 'missing' })
    ).toThrow(/run missing/)

    // Nothing happened: not handled (so the card still shows), no answer event, no outcome.
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(false)
    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.getOutcome('missing')).toBeNull()
  })

  it('refuses a run-scoped answer that names no run, before it marks the card', () => {
    const s = makeStore()
    s.appendProjectEvent('p1', 'router-error', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    for (const action of ['accept-output', 'redo-output', 'retry-once', 'stop-run'] as const) {
      expect(() => s.answerPending({ eventId, action })).toThrow(/names no run/)
    }
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(false)
  })

  it('lets redo-output reject evidence that passed: that is what a feedback redo needs', () => {
    const s = makeStore()
    seedRun(s, 'r1')
    const accepted = claim(s)
    s.settleAcceptance({ decisionId: accepted.id, outcome: OUTCOME('evidence-passed') })
    const redo = claim(s, 'm2')
    s.appendProjectEvent('p1', 'evidence-passed', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    s.answerPending({
      eventId,
      action: 'redo-output',
      decisionId: redo.id,
      runId: 'r1',
      feedback: 'the tests do not cover the retry',
      outcome: OUTCOME('rejected')
    })

    expect(s.getOutcome('r1')).toMatchObject({ outcome: 'rejected' })
    expect(s.getDecision(redo.id)).toMatchObject({ stage: 'applied', verdict: { kind: 'retry' } })
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(true)
  })

  it('refuses to reject evidence that passed for any answer but redo-output', () => {
    const s = makeStore()
    seedRun(s, 'r1')
    s.settleAcceptance({ decisionId: claim(s).id, outcome: OUTCOME('evidence-passed') })
    const { id } = claim(s, 'm2')
    s.appendProjectEvent('p1', 'evidence-passed', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    expect(() =>
      s.answerPending({
        eventId,
        action: 'acknowledge',
        decisionId: id,
        runId: 'r1',
        outcome: OUTCOME('rejected')
      })
    ).toThrow(/only redo-output rejects evidence that passed, not acknowledge/)

    expect(s.getOutcome('r1')?.outcome).toBe('evidence-passed')
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(false)
  })

  it('refuses an outcome the stored one cannot become, leaving the card unmarked', () => {
    const s = makeStore()
    seedRun(s, 'r1')
    s.settleAcceptance({ decisionId: claim(s).id, outcome: OUTCOME('accepted') })
    const { id } = claim(s, 'm2')
    s.appendProjectEvent('p1', 'evidence-passed', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    expect(() =>
      s.answerPending({
        eventId,
        action: 'accept-output',
        decisionId: id,
        runId: 'r1',
        outcome: OUTCOME('rejected')
      })
    ).toThrow(/terminal/)

    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(false)
    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.getOutcome('r1')?.outcome).toBe('accepted')
  })

  it('rolls the whole answer back when the last write fails', () => {
    const { store: s, path } = freshFileLedger()
    const { id } = claim(s)
    seedRun(s, 'r1')
    s.appendProjectEvent('p1', 'evidence-passed', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id
    // A write that fails for real, after the answer and the handled mark have landed: every check
    // above passes, so only the transaction can keep the card and the decision together.
    const db = new SyncDatabase(path)
    try {
      db.exec(
        "CREATE TRIGGER refuse_outcome BEFORE INSERT ON steward_run_outcomes BEGIN SELECT RAISE(ABORT, 'disk full'); END"
      )
    } finally {
      db.close()
    }

    expect(() =>
      s.answerPending({
        eventId,
        action: 'accept-output',
        decisionId: id,
        runId: 'r1',
        outcome: OUTCOME('accepted')
      })
    ).toThrow(/disk full/)

    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(false)
    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.getOutcome('r1')).toBeNull()
    expect(s.listEvents('r1').filter((event) => event.kind === 'human-action')).toEqual([])
  })

  it('refuses an unknown event, an action outside the enum and an unknown decision, writing nothing', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.appendProjectEvent('p1', 'evidence-passed', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    expect(() => s.answerPending({ eventId: 9999, action: 'acknowledge' })).toThrow(/event 9999/)
    expect(() => s.answerPending({ eventId, action: 'launch-everything' as never })).toThrow(
      /action/
    )
    expect(() =>
      s.answerPending({ eventId, action: 'accept-output', decisionId: id + 100 })
    ).toThrow(/decision/)

    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.listProjectEvents('p1')).toMatchObject([{ id: eventId, handled: false }])
  })

  it('refuses a card that has already been answered, so a rejected card cannot be approved after it', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.appendProjectEvent('p1', 'decision-pending', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id
    s.answerPending({ eventId, action: 'reject-dispatch', decisionId: id })

    // The card is spent. A second answer — an approval, above all — must not reach the decision:
    // it would re-apply its verdict and spend the "just this once" a rejected card never got.
    expect(() =>
      s.answerPending({ eventId, action: 'approve-dispatch-once', decisionId: id })
    ).toThrow(/the card has already been answered/)
    expect(s.getDecision(id)?.verdict.kind).toBe('escalate')
  })

  it('refuses a decision that is not the one this card asked', () => {
    const s = makeStore()
    seedRun(s, 'r1')
    seedRun(s, 'r2')
    // Two decisions about the same project and task, one per run — the shape a retry leaves behind.
    const asked = s.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r1',
      triggerId: 'run:r1',
      inputJson: '{}'
    })
    const other = s.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r2',
      triggerId: 'run:r2',
      inputJson: '{}'
    })
    s.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: 'failure:r1',
      payload: '{}',
      runId: 'r1',
      taskId: 't1'
    })
    const eventId = s.listProjectEvents('p1')[0].id

    expect(() =>
      s.answerPending({ eventId, action: 'accept-output', decisionId: other.id })
    ).toThrow(/its run is r2, but the card's is r1/)

    // Nothing landed: the card still asks, and neither decision was answered.
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(false)
    expect(s.getDecision(asked.id)?.stage).toBe('pending')
    expect(s.getDecision(other.id)?.stage).toBe('pending')

    // The decision the card actually asked is the one that answers it.
    s.answerPending({ eventId, action: 'accept-output', decisionId: asked.id })
    expect(s.getDecision(asked.id)?.stage).toBe('applied')
  })

  it('refuses a decision from another project, whatever the card names', () => {
    const s = makeStore()
    const foreign = s.claimTrigger({
      projectId: 'p2',
      taskId: null,
      runId: null,
      triggerId: 'm:p2',
      inputJson: '{}'
    })
    s.appendProjectEvent('p1', 'router-error', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    expect(() =>
      s.answerPending({ eventId, action: 'acknowledge', decisionId: foreign.id })
    ).toThrow(/its project is p2, but the card's is p1/)

    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(false)
    expect(s.getDecision(foreign.id)?.stage).toBe('pending')
  })

  it('refuses a decision about another task', () => {
    const s = makeStore()
    const otherTask = s.claimTrigger({
      projectId: 'p1',
      taskId: 't2',
      runId: null,
      triggerId: 'other-task',
      inputJson: '{}'
    })
    s.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: 'failure:t1',
      payload: '{}',
      runId: null,
      taskId: 't1'
    })
    const eventId = s.listProjectEvents('p1')[0].id

    expect(() =>
      s.answerPending({ eventId, action: 'acknowledge', decisionId: otherTask.id })
    ).toThrow(/its task is t2, but the card's is t1/)

    expect(s.getDecision(otherTask.id)?.stage).toBe('pending')
  })
})

describe('releaseClaim', () => {
  it('deletes a pending claim, so the same trigger can be claimed and judged again', () => {
    const s = makeStore()
    const { claimed, id } = claim(s)

    expect(claimed).toBe(true)
    expect(s.releaseClaim(id)).toBe(true)
    expect(s.getDecision(id)).toBeNull()

    // Idempotency lives in the claim table: with the row gone, the redelivered trigger is fresh.
    expect(claim(s)).toMatchObject({ claimed: true, stage: 'pending' })
    expect(s.listDecisions()).toHaveLength(1)
  })

  it('refuses to delete an applied decision, so a settled conclusion is never lost', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleDecision(id, settle0())

    expect(s.releaseClaim(id)).toBe(false)
    expect(s.getDecision(id)).toMatchObject({ stage: 'applied', rule: 'wait' })
  })

  it('answers false for an id the ledger does not hold', () => {
    const s = makeStore()
    expect(s.releaseClaim(404)).toBe(false)
  })
})

describe('listDecisions', () => {
  it('lists oldest first, filtered by project or task, and caps the limit at the newest', () => {
    const s = makeStore()
    const a = claim(s, 'a')
    const b = claim(s, 'b')
    const c = s.claimTrigger({
      projectId: 'p2',
      taskId: 't2',
      runId: null,
      triggerId: 'c',
      inputJson: '{}'
    })

    expect(s.listDecisions().map((decision) => decision.id)).toEqual([a.id, b.id, c.id])
    expect(s.listDecisions({ projectId: 'p1' }).map((decision) => decision.id)).toEqual([
      a.id,
      b.id
    ])
    expect(s.listDecisions({ limit: 1 }).map((decision) => decision.id)).toEqual([c.id])
    expect(s.listDecisions({ taskId: 't2' }).map((decision) => decision.id)).toEqual([c.id])
    expect(s.listDecisions({ projectId: 'nope' })).toEqual([])
  })
})

describe('setTaskState', () => {
  it('moves a task into a state, and refuses one the ledger does not hold', () => {
    const s = makeStore()
    begin(s)

    s.setTaskState('t1', 'needs-human')

    expect(s.listTasks()).toMatchObject([{ id: 't1', state: 'needs-human' }])
    expect(() => s.setTaskState('missing', 'finished')).toThrow(/task missing/)
  })
})

describe('the shared router types', () => {
  it('exposes the rule enum and a guard that admits exactly its members', () => {
    const rules = [
      'dispatch-task',
      'retry-run',
      'escalate-ambiguous',
      'accept-report',
      'budget-stop',
      'admission-deferred',
      'wait'
    ]

    expect(rules.every(isStewardRouterRule)).toBe(true)
    expect(isStewardRouterRule('dispatch')).toBe(false)
    expect(isStewardRouterRule('')).toBe(false)
  })
})

describe('rejectOnce', () => {
  it('writes the veto, the closed card and the answer event in one commit', () => {
    const s = makeStore()
    seedRun(s, 'r1')
    s.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'decision-pending',
      dedupeKey: 'decision:1',
      runId: 'r1',
      taskId: 't1',
      payload: '{}'
    })
    const card = s.listProjectEvents('p1').find((event) => event.kind === 'decision-pending')
    if (card === undefined) {
      throw new Error('the card is missing')
    }
    const overrideId = s.rejectOnce({
      projectId: 'p1',
      rule: 'dispatch-task',
      taskId: 't1',
      eventId: card.id
    })
    expect(s.listOverrides('p1')).toEqual([{ id: overrideId, rule: 'dispatch-task', taskId: 't1' }])
    expect(s.listProjectEvents('p1').find((event) => event.id === card.id)?.handled).toBe(true)
    expect(s.listEvents('r1').map((event) => event.kind)).toContain('human-action')
  })

  it('rolls the veto back when the card does not exist', () => {
    const s = makeStore()
    expect(() =>
      s.rejectOnce({ projectId: 'p1', rule: 'dispatch-task', taskId: 't1', eventId: 999 })
    ).toThrow()
    // The override is inserted first inside the transaction; a refusal after it must take it back.
    expect(s.listOverrides('p1')).toEqual([])
  })

  it('refuses a card someone already answered, and writes no veto for it', () => {
    const s = makeStore()
    seedRun(s, 'r1')
    s.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: 'failure:r1',
      runId: 'r1',
      taskId: 't1',
      payload: '{}'
    })
    const card = s.listProjectEvents('p1').find((event) => event.kind === 'router-error')
    s.answerPending({ eventId: card?.id ?? 0, action: 'acknowledge' })

    expect(() =>
      s.rejectOnce({ projectId: 'p1', rule: 'retry-run', taskId: 't1', eventId: card?.id ?? 0 })
    ).toThrow(/already been answered/)

    // A stale click must not stop every later automatic retry of the task.
    expect(s.listOverrides('p1')).toEqual([])
  })
})

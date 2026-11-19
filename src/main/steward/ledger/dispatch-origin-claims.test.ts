/**
 * The origin claim (M4 §5.1, codex B3): one task per external object, decided inside the dispatch's
 * own transaction.
 *
 * Every case here is the ledger's, not the rule's: the claim, the release and the reclaim are writes,
 * and the design's acceptance is about what the tables hold after two dispatches race — not about
 * which one a reader happened to see first.
 */
import { describe, expect, it } from 'vitest'
import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import { OriginClaimTakenError } from './dispatch-origin-claims'
import { claim, makeStore, settle0, type Store } from './store-router-fixtures.test-support'

const ORIGIN = 'gh:github.com:acme/app:issue:12'

/** A claimed decision that then dispatches one attempt on the object, and settles as the router would. */
function dispatchOnObject(
  s: Store,
  over: { decisionId: number; taskId: string; originKey: string }
) {
  claim(s, `trigger:${String(over.decisionId)}`)
  const { runId } = s.beginAttemptRun({
    decisionId: over.decisionId,
    taskId: over.taskId,
    projectId: 'p1',
    goal: 'g',
    acceptanceJson: '{}',
    attemptOf: null,
    worktreeId: 'w1',
    cwd: '/w',
    agentArgs: '',
    agentEnv: '{}',
    launchCommand: 'claude',
    originKey: over.originKey
  })
  s.settleDecision(over.decisionId, settle0({ rule: 'external-task', verdictKind: 'dispatch' }))
  return { runId }
}

/** Settle the dispatch decision with a business outcome, as the router's conclusion does. */
function conclude(
  s: Store,
  decisionId: number,
  runId: string,
  taskId: string,
  outcome: string
): void {
  const row: StewardRunOutcome = {
    runId,
    taskId,
    outcome: outcome as StewardRunOutcome['outcome'],
    evidenceJson: '{}',
    decidedBy: 'auto',
    at: 1
  }
  s.settleConclusion({ decisionId, outcome: row, decision: settle0({ rule: 'accept-report' }) })
}

describe('origin claims', () => {
  it('lets one of two dispatches for the same object win, and the loser leaves no run', () => {
    const s = makeStore()
    const first = dispatchOnObject(s, { decisionId: 1, taskId: 't1', originKey: ORIGIN })
    claim(s, 'trigger:2')
    // Mutation: drop `ON CONFLICT DO NOTHING` (or the changes check) → both dispatches write a run
    // and the object is worked by two tasks, which is the whole thing §5.1 exists to stop.
    let thrown: unknown = null
    try {
      s.beginAttemptRun({
        decisionId: 2,
        taskId: 't2',
        projectId: 'p1',
        goal: 'g',
        acceptanceJson: '{}',
        attemptOf: null,
        worktreeId: 'w1',
        cwd: '/w',
        agentArgs: '',
        agentEnv: '{}',
        launchCommand: 'claude',
        originKey: ORIGIN
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(OriginClaimTakenError)
    expect((thrown as OriginClaimTakenError).holderDecisionId).toBe(1)
    // The loser's run rolled back with its claim: one run, and it is the winner's.
    expect(s.listRuns().map((run) => run.id)).toEqual([first.runId])
    expect(s.listRuns()[0]?.taskId).toBe('t1')
    expect(s.originClaimHolder('p1', ORIGIN)).toBe('t1')
  })

  it('hands the claim to a retry of the same task instead of refusing it as a second task', () => {
    const s = makeStore()
    dispatchOnObject(s, { decisionId: 1, taskId: 't1', originKey: ORIGIN })
    const retry = s.beginAttemptRun({
      decisionId: 2,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: 'any',
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude',
      originKey: ORIGIN
    })
    // Mutation: refuse every existing claim → a retry of an external task can never start, and the
    // object either goes unworked or is worked by a second task.
    expect(s.getRun(retry.runId)?.taskId).toBe('t1')
    expect(s.originClaimHolder('p1', ORIGIN)).toBe('t1')
  })

  it('releases the claim when the work ends, and keeps it while a person still owes an answer', () => {
    const outcomes: readonly [string, boolean][] = [
      ['accepted', true],
      ['failed', true],
      ['not-verified', true],
      ['evidence-passed', false],
      ['rejected', false]
    ]
    for (const [outcome, releases] of outcomes) {
      const s = makeStore()
      const { runId } = dispatchOnObject(s, { decisionId: 1, taskId: 't1', originKey: ORIGIN })
      conclude(s, 1, runId, 't1', outcome)
      // Mutation: release on every outcome → a `needs-human`/`evidence-passed` object is opened to a
      // second task while the person still has the card; never release → the object is blocked for
      // ever by a finished task (§5.1's leak).
      expect(s.hasOriginClaim('p1', ORIGIN)).toBe(!releases)
    }
  })

  it('reclaims a dead process’s claim, and never one a live run or a waiting person holds', () => {
    const s = makeStore()
    const { runId } = dispatchOnObject(s, { decisionId: 1, taskId: 't1', originKey: ORIGIN })
    const fresh = dispatchOnObject(s, {
      decisionId: 2,
      taskId: 't2',
      originKey: 'gh:github.com:acme/app:issue:13'
    })
    const held = dispatchOnObject(s, {
      decisionId: 3,
      taskId: 't3',
      originKey: 'gh:github.com:acme/app:issue:14'
    })
    // The first object's process died before anything concluded its run: the decision is settled, the
    // run is terminal, and no outcome ever landed — the exact leftover §5.1 sends a person looking.
    // The other two are a live run and a run a person has not answered.
    s.finishRun(runId, 'failed', 10)
    s.settleRunForHuman(held.runId, 10)
    // Mutation: reclaim on age alone → the live run's object is freed and a second task starts on it;
    // drop the `needs-human` case → a person's open card stops blocking the object.
    expect(s.reclaimOriginClaims(Date.now() + 60_000)).toBe(1)
    expect(s.hasOriginClaim('p1', ORIGIN)).toBe(false)
    expect(s.hasOriginClaim('p1', 'gh:github.com:acme/app:issue:13')).toBe(true)
    expect(s.hasOriginClaim('p1', 'gh:github.com:acme/app:issue:14')).toBe(true)
    expect(s.getRun(fresh.runId)?.state).toBe('launching')
  })

  it('keeps the claim of a run whose judgement is still owed', () => {
    const s = makeStore()
    claim(s, 'trigger:1')
    const { runId } = s.beginAttemptRun({
      decisionId: 1,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: null,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude',
      originKey: ORIGIN
    })
    // The process died and the claim was never settled: boot's reconciliation still owes this run a
    // judgement, and freeing the object first would let a second task in before that happens.
    s.finishRun(runId, 'failed', 10)
    // Mutation: reclaim anything terminal → the unjudged run loses its claim and a second task starts
    // on the object the boot sweep is about to settle.
    expect(s.reclaimOriginClaims(Date.now() + 60_000)).toBe(0)
    expect(s.hasOriginClaim('p1', ORIGIN)).toBe(true)
  })

  it('records a merged event as merged, and leaves a skipped one skipped', () => {
    const s = makeStore()
    s.recordTrigger({
      id: 'e1',
      projectId: 'p1',
      source: 'github',
      externalId: `${ORIGIN}:1`,
      originKey: ORIGIN,
      summary: 'issue 12',
      state: { kind: 'accepted' },
      at: 1
    })
    s.recordTrigger({
      id: 'e2',
      projectId: 'p1',
      source: 'github',
      externalId: 'gh:github.com:acme/app:issue:99:1',
      originKey: 'gh:github.com:acme/app:issue:99',
      summary: 'issue 99',
      state: { kind: 'skipped', reason: 'not-authorized' },
      at: 1
    })
    // Mutation: mark unconditionally (no `state = 'accepted'` guard) → a skipped event loses the
    // reason it was skipped, and C-M4-1's "why did nothing run" answer becomes "merged".
    expect(s.markTriggerMerged(`${ORIGIN}:1`)).toBe(true)
    expect(s.markTriggerMerged('gh:github.com:acme/app:issue:99:1')).toBe(false)
    expect(s.getTrigger(`${ORIGIN}:1`)?.state).toBe('merged')
    expect(s.getTrigger('gh:github.com:acme/app:issue:99:1')).toMatchObject({
      state: 'skipped',
      skipReason: 'not-authorized'
    })
  })

  it('finds a task’s object from the decision that dispatched it', () => {
    const s = makeStore()
    const { runId } = dispatchOnObject(s, { decisionId: 1, taskId: 't1', originKey: ORIGIN })
    // The conclusion is what names the task a dispatch produced; without it the object is unfindable
    // and a retry cannot re-claim.
    s.settleConclusion({
      decisionId: 1,
      decision: settle0({
        rule: 'external-task',
        verdictKind: 'dispatch',
        producedJson: JSON.stringify({ dispatch: { runId, taskId: 't1' } }),
        triggerJson: JSON.stringify({ kind: 'external', originKey: ORIGIN })
      })
    })
    // Mutation: read `taskId` from the decision row instead of `produced.dispatch.taskId` → the
    // claim row's decision has no taskId (the dispatch decision's claim names none), and a retry
    // silently stops re-claiming.
    expect(s.originKeyOfTask('t1')).toBe(ORIGIN)
    expect(s.originKeyOfTask('t2')).toBe(null)
  })
})

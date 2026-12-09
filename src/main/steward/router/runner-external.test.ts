/**
 * The external event's route through the loop (M4 §5.1): the object claim decides which event starts
 * a task and which one merges into the task already there, and the conclusion is recorded under the
 * rule that actually judged it.
 *
 * The ledger's own claim semantics are in `ledger/dispatch-origin-claims.test.ts`; what is proved
 * here is that the loop reaches them — the snapshot path, the lost-race path, and the retry that
 * must not revive a task while another one works the same object (NSF-4).
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { buildSnapshot } from './snapshot'
import * as s from './runner.test-support'
import { draftPlan } from './evaluate.test-support'
import { runEnded } from './runner-runs.test-support'

const { NOW, makeRunner } = s

const ORIGIN = 'gh:github.com:acme/app:issue:12'

/** One GitHub event for the object: the eighth rule's own trigger shape (design §5.1). */
const event = (distinct: string): RouterTrigger => ({
  kind: 'external',
  id: `external:${ORIGIN}:${distinct}`,
  projectId: 'p1',
  source: 'github',
  summary: 'issue 12 asks for a fix',
  rawRef: { source: 'github', externalId: `${ORIGIN}:${distinct}` },
  plannedAt: null,
  originKey: ORIGIN
})

/** The trigger row an adapter writes before handing the event to the router (C-M4-1). */
function record(state: typeof s.state, distinct: string): void {
  state.store.recordTrigger({
    id: `row-${distinct}`,
    projectId: 'p1',
    source: 'github',
    externalId: `${ORIGIN}:${distinct}`,
    originKey: ORIGIN,
    summary: 'issue 12 asks for a fix',
    state: { kind: 'accepted' },
    at: NOW
  })
}

describe('external events and their object claim', () => {
  it('starts one task for the object and merges the next event into it', async () => {
    const r = makeRunner()
    s.seedProject()
    record(s.state, 'a')
    record(s.state, 'b')

    await r.submit(event('a'))
    await r.submit(event('b'))

    // One task, one run: the second event saw the claim and merged instead of dispatching beside it.
    // Mutation: judge `external-task` without consulting `originInFlight` → a second run starts on the
    // same object and two workers edit one issue.
    expect(s.state.store.listTasks().filter((task) => task.projectId === 'p1')).toHaveLength(1)
    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.store.getTrigger(`${ORIGIN}:b`)?.state).toBe('merged')
    const merged = s.state.store.listDecisions().find((d) => d.triggerId === event('b').id)
    expect(merged).toMatchObject({
      stage: 'applied',
      rule: 'external-task',
      verdict: { kind: 'wait' },
      produced: { merged: { originKey: ORIGIN, taskId: s.state.dispatched[0]?.taskId ?? null } }
    })
  })

  it('records the dispatch under external-task, with the object it claimed', async () => {
    const r = makeRunner()
    s.seedProject()
    await r.submit(event('a'))

    const decision = s.state.store.listDecisions().find((d) => d.triggerId === event('a').id)
    // Mutation: pass a literal 'dispatch-task' in `performVerdict` → the replay claims a rule that
    // never judged this event, and `--verify` rejudges under it.
    expect(decision).toMatchObject({
      stage: 'applied',
      rule: 'external-task',
      verdict: { kind: 'dispatch' }
    })
    expect(s.state.store.hasOriginClaim('p1', ORIGIN)).toBe(true)
    // The event's own identity travels with the dispatch, so the task card links back to it (C-M4-15).
    expect(decision?.produced).toMatchObject({
      origin: { source: 'github', externalId: `${ORIGIN}:a` }
    })
  })

  it('merges when the claim lands between the snapshot and the dispatch', async () => {
    // Two routers judging the same object at once: this one read "nothing in flight" before the
    // other's claim committed, so the only thing that can stop it is the claim inside the dispatch
    // transaction (§5.1, codex B3).
    const r = makeRunner({
      snapshot: async (trigger) => ({
        ...(await buildSnapshot(s.state.store, trigger, NOW)),
        originInFlight: trigger.kind === 'external' ? false : null
      })
    })
    s.seedProject()
    const other = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'other-router',
      inputJson: '{}'
    })
    s.state.store.beginAttemptRun({
      decisionId: other.id,
      taskId: 't-other',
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
    record(s.state, 'a')

    await r.submit(event('a'))

    // Mutation: claim with a plain INSERT (no ON CONFLICT DO NOTHING / no changes check) → this
    // dispatch throws or writes a second task beside the one the other router started.
    expect(s.state.store.listTasks().map((task) => task.id)).toEqual(['t-other'])
    expect(s.state.store.getTrigger(`${ORIGIN}:a`)?.state).toBe('merged')
    expect(
      s.state.store.listDecisions().find((d) => d.triggerId === event('a').id)?.produced
    ).toMatchObject({ merged: { originKey: ORIGIN, taskId: 't-other' } })
  })

  it('refuses a retry whose object another task now works, without starting anything', async () => {
    const r = makeRunner()
    s.seedProject()
    // The task's object, read from the decision that dispatched it, is what a retry re-claims.
    await r.submit(event('a'))
    const first = s.state.dispatched[0]
    expect(first?.taskId).toBeDefined()
    const firstRun = s.state.store.findRunByDecisionId(
      s.state.store.listDecisions().find((d) => d.triggerId === event('a').id)?.id ?? 0
    )
    expect(firstRun?.taskId).toBe(first?.taskId)
    // The first task's work ended and was concluded `failed`, which released its claim (§5.1) ...
    s.state.store.finishRun(firstRun?.id ?? '', 'failed', NOW, {
      kind: 'finished',
      payload: '{}',
      at: NOW
    })
    const draftJson = JSON.stringify({
      goal: 'issue 12 asks for a fix',
      acceptance: { criteria: ['pnpm test passes'], readonly: false },
      agent: 'claude'
    })
    s.state.store.settleConclusion({
      decisionId: s.state.store.listDecisions().find((d) => d.triggerId === event('a').id)?.id ?? 0,
      outcome: {
        runId: firstRun?.id ?? '',
        taskId: first?.taskId ?? '',
        outcome: 'failed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: NOW
      },
      decision: {
        rule: 'external-task',
        verdictKind: 'dispatch',
        reason: 'the attempt failed',
        // The conclusion keeps the dispatch it produced and the trigger that judged it: a retry reads
        // its object from these two columns (`originKeyOfTask`).
        producedJson: JSON.stringify({ dispatch: { runId: firstRun?.id, taskId: first?.taskId } }),
        triggerJson: JSON.stringify(event('a')),
        draftJson: draftJson,
        draftDigest: createHash('sha256').update(draftJson).digest('hex'),
        snapshotJson: '{}',
        snapshotDigest: 'd',
        ruleVersion: 1
      }
    })
    expect(s.state.store.hasOriginClaim('p1', ORIGIN)).toBe(false)
    // ... and a different task took the object in the meantime.
    const held = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'other-router',
      inputJson: '{}'
    })
    s.state.store.beginAttemptRun({
      decisionId: held.id,
      taskId: 't-other',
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
    const runsBefore = s.state.store.listRuns().length

    // The old task's retry arrives: it re-claims the object in the same transaction as its attempt.
    await r.submit(runEnded(firstRun?.id ?? ''))

    // Mutation: treat a lost claim as an ordinary dispatch (or hand the claim over regardless of the
    // holding task) → the retry writes a run on the old task and two work lines revise one object,
    // exactly what NSF-4 refuses.
    expect(s.state.store.listRuns()).toHaveLength(runsBefore)
    const decision = s.state.store.listDecisions().at(-1)
    expect(decision).toMatchObject({ rule: 'retry-run', verdict: { kind: 'escalate' } })
    expect(s.state.store.listProjectEvents('p1').some((e) => e.kind === 'router-error')).toBe(true)
  })
})

describe('look-around drafting (M5 §4.1)', () => {
  it('skips the drafted plan for a look and keeps it for every other external source', async () => {
    const drafted: string[] = []
    const r = makeRunner({
      draftPlan: async (trigger) => {
        drafted.push(trigger.kind === 'external' ? trigger.source : trigger.kind)
        return draftPlan()
      }
    })
    s.seedProject()
    const look: RouterTrigger = {
      kind: 'external',
      id: 'external:look:p1:d1',
      projectId: 'p1',
      source: 'look-around',
      summary: 'the daily read-only look',
      rawRef: { source: 'look-around', externalId: 'look:p1:d1' },
      plannedAt: null,
      originKey: 'look:p1:d1'
    }
    await r.submit(look)
    record(s.state, 'g1')
    await r.submit(event('g1'))

    // Mutation: let `draftOf` hand a look to the drafter → the spy sees 'look-around', and the
    // template intent's fixed goal would be replaced by whatever the model drafted.
    expect(drafted).toEqual(['github'])
  })
})

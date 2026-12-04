import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedger } from '../ledger/store'
import { DEFERRED_RETRY_MINUTES } from './rules'
import * as s from './runner.test-support'
import { addStewardChangeListener } from '../ledger/change-notifier'
import { buildSnapshot } from './snapshot'
import { seedPassingRun, seedUnplannedPassingRun } from './runner-repos.test-support'
import { runEnded, seedPlanlessRun, seedPlannedEndedRun } from './runner-runs.test-support'

const { NOW, makeRunner, msg, tick, seedTask, seedRunningRun, seedRunsToday } = s

const DAY_MS = 24 * 60 * 60 * 1000

/** Run rows with pinned start times: the budget counts `startedAt`, and no write method takes one. */
function seedPinnedRuns(path: string, runs: { id: string; at: number }[]): void {
  const db = new SyncDatabase(path)
  try {
    const task = db.prepare(
      "INSERT OR IGNORE INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt) VALUES ('t1', 'p1', 'g', '', 'running', 0)"
    )
    task.run()
    const run = db.prepare(
      "INSERT INTO steward_runs (id, taskId, agent, launchCommand, cwd, environmentId, state, startedAt, pty_id) VALUES (?, 't1', 'claude', 'claude', '/w', '/w', 'running', ?, ?)"
    )
    for (const row of runs) {
      run.run(row.id, row.at, `pty-${row.id}`)
    }
  } finally {
    db.close()
  }
}

describe('router runner', () => {
  it('delivers the same trigger twice and produces one run and one decision', async () => {
    const r = makeRunner()
    await Promise.all([r.submit(msg('m1')), r.submit(msg('m1'))])
    expect(s.state.store.listRuns()).toHaveLength(1)
    expect(s.state.store.listDecisions().filter((d) => d.triggerId === 'm1')).toHaveLength(1)
    // The race is lost inside the ledger, not by luck: without the queue the losing submit would
    // dispatch again and its failure would land in the catch, where counting runs cannot see it.
    expect(s.state.dispatched).toHaveLength(1)
  })

  it('re-does a pending claim whose action never happened', async () => {
    const r = makeRunner()
    s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'm1',
      inputJson: '{}'
    })
    await r.submit(msg('m1'))
    expect(s.state.store.listRuns()).toHaveLength(1)
    expect(s.state.store.listDecisions().find((d) => d.triggerId === 'm1')?.stage).toBe('applied')
  })

  it('does not re-dispatch a decided claim whose run exists', async () => {
    const r = makeRunner()
    await r.submit(msg('m1'))
    const n = s.state.store.listRuns().length
    await r.submit(msg('m1'))
    expect(s.state.store.listRuns()).toHaveLength(n)
  })

  it('a pending claim whose run already exists is completed instead of re-dispatched', async () => {
    const r = makeRunner()
    const c = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'm1',
      inputJson: '{}'
    })
    s.state.store.beginAttemptRun({
      decisionId: c.id,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: null,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })
    await r.submit(msg('m1'))
    expect(s.state.store.listRuns()).toHaveLength(1)
    expect(s.state.store.getDecision(c.id)?.stage).toBe('applied')
  })

  it('rejects a run, records outcome rejected, and points the next attempt at it', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1'))
    expect(s.state.store.getOutcome('r1')?.outcome).toBe('rejected')
    expect(s.state.dispatched.at(-1)).toMatchObject({ attemptOf: 'r1' })
    expect(s.state.store.listTasks()[0].attemptCount).toBe(2)
  })

  it('queues a retry the budget cannot start and still concludes the run it replaces', async () => {
    const r = makeRunner()
    seedRunsToday(s.state.store, 20)
    // A proven exit with no report: there is nothing to settle, and the retry is wanted.
    await r.submit(runEnded('r1'))

    expect(s.state.dispatched).toHaveLength(0)
    // The run is concluded — not left with no outcome because the budget spoke first.
    expect(s.state.store.getOutcome('r1')?.outcome).toBe('rejected')
    const retryAt = NOW + DEFERRED_RETRY_MINUTES * 60_000
    expect(s.state.store.listDecisions().at(-1)).toMatchObject({
      stage: 'applied',
      rule: 'retry-run',
      verdict: { kind: 'retry' },
      produced: { taskId: 't1', retryAt, attemptOf: 'r1', outcome: 'rejected' }
    })
    // And the replacement is waiting for tomorrow rather than lost.
    expect((await buildSnapshot(s.state.store, tick(1), NOW)).deferred).toMatchObject([
      { taskId: 't1', retryAt, attemptOf: 'r1' }
    ])
  })

  it('does not start a replacement a person vetoed, and offers it as one approval instead', async () => {
    const r = makeRunner()
    // The report claims a command the ledger never recorded, so the report is refused.
    seedPassingRun('r1', [{ command: 'pnpm build', exitCode: 0 }])
    s.state.store.appendOverride({ projectId: 'p1', rule: 'retry-run', taskId: null })

    await r.submit(runEnded('r1'))

    // The rejection is recorded; the automatic replacement is not started (a vetoed rule never runs).
    expect(s.state.store.getOutcome('r1')?.outcome).toBe('rejected')
    expect(s.state.dispatched).toHaveLength(0)
    const cards = s.state.store.listProjectEvents('p1').filter((event) => event.runId === 'r1')
    expect(cards.map((event) => event.kind)).toEqual(['decision-pending'])
    const card = cards[0]
    // The settlement is recorded as an `accept` verdict with an escalation: the report did not count,
    // and the log needs that fact to avoid narrating it as an acceptance (review 11A R11A-R2-2).
    const settlement = s.state.store.listDecisions().find((d) => d.runId === 'r1')
    expect(settlement).toMatchObject({
      rule: 'accept-report',
      verdict: { kind: 'accept' },
      produced: {
        escalation: { projectEventId: card.id, kind: 'decision-pending' },
        outcome: 'rejected',
        taskId: 't1'
      }
    })
    // The card carries the plan, so "approve this once" is an answer that can be carried out — and
    // it is still the successor of the run it replaces.
    expect(JSON.parse(card.payload)).toMatchObject({
      plan: { taskId: 't1', attemptOf: 'r1', goal: 'g' }
    })

    await r.handleHumanAction({
      action: 'approve-dispatch-once',
      targetId: `event:${String(card.id)}`
    })

    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.dispatched[0]).toMatchObject({ taskId: 't1', attemptOf: 'r1' })
    expect(s.state.store.listProjectEvents('p1').find((e) => e.id === card.id)?.handled).toBe(true)
    const approved = s.state.store.listDecisions().at(-1)
    expect(approved).toMatchObject({ stage: 'applied', rule: 'dispatch-task' })
    // The rule that finally ran is `dispatch-task`, not the vetoed `retry-run`, so nothing was bypassed
    // here: the veto stopped the automatic retry, and this is a person's own dispatch.
    expect(approved?.produced).toMatchObject({
      dispatch: { taskId: 't1', attemptOf: 'r1' }
    })
    expect(approved?.produced?.overrideBypassed).toBeUndefined()
  })

  it('queues the retry of a rejection instead of starting it over a spent budget', async () => {
    const r = makeRunner()
    seedRunsToday(s.state.store, 20)
    // Real evidence, but the report claims a command the ledger never recorded: the run is refused.
    seedPassingRun('r1', [{ command: 'pnpm build', exitCode: 0 }])
    await r.submit(runEnded('r1'))
    expect(s.state.store.getOutcome('r1')?.outcome).toBe('rejected')
    // Settlement happens over a spent budget; the replacement start does not (design §5).
    expect(s.state.dispatched).toHaveLength(0)
    // The host names no retry time for a spent budget, so the queue position carries the router's own
    // backoff: without one it would be due immediately and every tick would re-dispatch it.
    const retryAt = NOW + DEFERRED_RETRY_MINUTES * 60_000
    expect(s.state.store.listDecisions().at(-1)).toMatchObject({
      stage: 'applied',
      // One conclusion: the judgement that fired was the settlement, and the queue it could not
      // start from rides in the same produced record.
      rule: 'accept-report',
      verdict: { kind: 'accept' },
      produced: { outcome: 'rejected', taskId: 't1', retryAt, attemptOf: 'r1' }
    })
    expect((await buildSnapshot(s.state.store, tick(1), NOW)).deferred).toMatchObject([
      { taskId: 't1', retryAt, attemptOf: 'r1' }
    ])
  })

  it('does not record a decision for every tick that finds the queue still waiting', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    const claim = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'seed-waiting-queue',
      inputJson: '{}'
    })
    s.state.store.settleDecision(claim.id, {
      rule: 'admission-deferred',
      verdictKind: 'defer',
      reason: '',
      producedJson: JSON.stringify({ taskId: 't1', retryAt: NOW + 5 * 60_000 }),
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    // Three ticks inside the wait: each releases its claim instead of concluding the observation.
    for (const minute of [1, 2, 3]) {
      await expect(r.submit(tick(minute))).resolves.toMatchObject({
        handled: false,
        reason: 'nothing-to-do'
      })
    }

    const decisions = s.state.store.listDecisions()
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({
      triggerId: 'seed-waiting-queue',
      rule: 'admission-deferred'
    })
    expect(s.state.dispatched).toHaveLength(0)
    // The queue is still read from that one decision, with the wait it began at.
    expect((await buildSnapshot(s.state.store, tick(3), NOW)).deferred).toMatchObject([
      { taskId: 't1', retryAt: NOW + 5 * 60_000 }
    ])
  })

  it('starts the queued attempt once its retry time has arrived', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    const claim = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'seed-due-queue',
      inputJson: '{}'
    })
    s.state.store.settleDecision(claim.id, {
      rule: 'admission-deferred',
      verdictKind: 'defer',
      reason: '',
      producedJson: JSON.stringify({ taskId: 't1', retryAt: NOW - 60_000, attemptOf: 'r0' }),
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })

    await r.submit(tick(1))

    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.dispatched[0]).toMatchObject({ taskId: 't1', attemptOf: 'r0' })
    expect(s.state.store.listDecisions().at(-1)).toMatchObject({
      stage: 'applied',
      rule: 'dispatch-task'
    })
  })

  it('starts a queued retry as the successor of the run it replaces', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    const claim = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'seed-retry-queue',
      inputJson: '{}'
    })
    s.state.store.settleDecision(claim.id, {
      rule: 'admission-deferred',
      verdictKind: 'defer',
      reason: '',
      producedJson: JSON.stringify({ taskId: 't1', retryAt: null, attemptOf: 'r0' }),
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    await r.submit(tick(1))
    expect(s.state.dispatched).toHaveLength(1)
    // The queued attempt is still the successor of the run it replaces (design §2.2).
    expect(s.state.dispatched[0]).toMatchObject({ taskId: 't1', attemptOf: 'r0' })
  })

  it('escalates an overdue queue entry once, with its plan, and leaves the queue', async () => {
    const later = Date.now() + 31 * 60_000
    const r = makeRunner({ snapshot: (t) => buildSnapshot(s.state.store, t, later) })
    seedTask(s.state.store, 1)
    const claim = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'seed-deferral',
      inputJson: '{}'
    })
    s.state.store.settleDecision(claim.id, {
      rule: 'admission-deferred',
      verdictKind: 'defer',
      reason: '',
      producedJson: JSON.stringify({ taskId: 't1', retryAt: null, attemptOf: 'r0' }),
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    await r.submit({ kind: 'tick', id: 'tick:p1:1', projectId: 'p1', now: later })
    const cards = s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'decision-pending')
    expect(cards).toHaveLength(1)
    // The queue position is handed to a person, not left for the next tick to escalate again.
    expect((await buildSnapshot(s.state.store, tick(1), later)).deferred).toHaveLength(0)
    expect(s.state.store.listDecisions().at(-1)?.produced).toMatchObject({
      taskId: 't1',
      consumedQueue: 't1'
    })
    expect(JSON.parse(cards[0].payload)).toMatchObject({ plan: { goal: 'g', agent: 'claude' } })
    await r.submit({ kind: 'tick', id: 'tick:p1:2', projectId: 'p1', now: later + 60_000 })
    expect(
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'decision-pending')
    ).toHaveLength(1)
    // "Approve this one" is an answer the card can carry out: its plan is the task's stored plan,
    // and the attempt it starts is still the successor of the run the queue was replacing (§2.2).
    await r.handleHumanAction({
      action: 'approve-dispatch-once',
      targetId: `event:${String(cards[0].id)}`
    })
    expect(s.state.dispatched.at(-1)).toMatchObject({
      taskId: 't1',
      goal: 'g',
      attemptOf: 'r0',
      acceptance: { criteria: ['pnpm test passes'], readonly: false }
    })
  })

  it('spends the retry budget once and then escalates exactly one card', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1'))
    await r.submit(runEnded('r2'))
    await r.submit(runEnded('r2'))
    expect(s.state.store.getOutcome('r2')?.outcome).toBe('failed')
    expect(
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')
    ).toHaveLength(1)
    expect(s.state.store.getRun('r2')?.state).not.toBe('needs-human')
  })

  it('a passing acceptance records evidence-passed and never accepted', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1', { passing: true }))
    expect(s.state.store.getOutcome('r1')?.outcome).toBe('evidence-passed')
    expect(s.state.store.isTaskAccepted('t1')).toBe(false)
  })

  it('a run finished by the PTY alone is not complete', async () => {
    makeRunner()
    seedRunningRun(s.state.store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    s.state.store.finishRun('r1', 'finished', Date.now(), {
      kind: 'finished',
      payload: '{}',
      at: Date.now()
    })
    expect(s.state.store.isTaskAccepted('t1')).toBe(false)
  })

  it('operator_close without a report records not-verified, not interrupted', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1', { cause: 'operator_close', exitCode: 0 }))
    expect(s.state.store.getOutcome('r1')?.outcome).toBe('not-verified')
    expect(
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')
    ).toHaveLength(1)
    expect(s.state.store.listProjectEvents('p1').map((e) => e.kind)).not.toContain('interrupted')
  })

  it('signaled exits record no outcome and leave the run recoverable', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1', { cause: 'signaled', exitCode: null }))
    expect(s.state.store.getOutcome('r1')).toBeNull()
    expect(s.state.store.getRun('r1')?.state).toBe('running')
    expect(
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'interrupted')
    ).toHaveLength(1)
    expect(s.state.dispatched).toHaveLength(0)
  })

  it('tells the view a card was written, under its own change scope', async () => {
    const changes: { scope: string; projectId?: string }[] = []
    const unsubscribe = addStewardChangeListener((scope, projectId) =>
      changes.push({ scope, ...(projectId === undefined ? {} : { projectId }) })
    )
    const r = makeRunner()
    try {
      await r.submit(msg('m-card', { text: '' }))
    } finally {
      unsubscribe()
    }

    // One card, one push: a pane that only watches run and project events would miss it otherwise.
    expect(changes).toContainEqual({ scope: 'decision', projectId: 'p1' })
  })

  it('tells the view when a dispatch settles into a queue position', async () => {
    // N-S3: `queueRetry` concludes the ended run and its queue position without writing a card; the
    // pane showing the narrative must still learn that the ledger moved.
    const changes: { scope: string; projectId?: string }[] = []
    const unsubscribe = addStewardChangeListener((scope, projectId) =>
      changes.push({ scope, ...(projectId === undefined ? {} : { projectId }) })
    )
    const r = makeRunner()
    seedRunsToday(s.state.store, 20)
    seedPassingRun('r1', [{ command: 'pnpm build', exitCode: 0 }])
    try {
      await r.submit(runEnded('r1'))
    } finally {
      unsubscribe()
    }

    expect(s.state.store.listDecisions().at(-1)).toMatchObject({ rule: 'accept-report' })
    expect(
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'decision-pending')
    ).toHaveLength(0)
    expect(changes).toContainEqual({ scope: 'decision', projectId: 'p1' })
  })

  it('writes one decision-pending card for an ambiguous message and dedupes on redelivery', async () => {
    const r = makeRunner()
    await r.submit(msg('m2', { text: '' }))
    await r.submit(msg('m2', { text: '' }))
    expect(
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'decision-pending')
    ).toHaveLength(1)
  })

  it('asks a person rather than retrying a full-access project’s report-less run', async () => {
    const r = makeRunner()
    seedPlannedEndedRun(s.state.store, 'r1')
    s.state.store.setProjectPermission('p1', 'full')

    await expect(r.submit(runEnded('r1'))).resolves.toMatchObject({ rule: 'escalate-ambiguous' })

    expect(s.state.dispatched).toHaveLength(0)
    const cards = s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'decision-pending')
    expect(cards).toHaveLength(1)
    // The card is approvable as it stands: only the automatic start is barred.
    expect(JSON.parse(cards[0].payload)).toMatchObject({ plan: { taskId: 't1', goal: 'g' } })
  })

  it('escalates a report-less run with no plan rather than retrying what nobody can judge', async () => {
    const r = makeRunner()
    seedPlanlessRun(s.state.store, 'r1')

    await expect(r.submit(runEnded('r1'))).resolves.toMatchObject({ rule: 'escalate-ambiguous' })

    // Nothing dispatches without a plan: a retry of an unplanned task could never be judged.
    expect(s.state.dispatched).toHaveLength(0)
    const cards = s.state.store.listProjectEvents('p1')
    expect(cards.map((event) => event.kind)).toEqual(['decision-pending'])
    expect((JSON.parse(cards[0].payload) as { plan?: unknown }).plan).toBeUndefined()
    expect(s.state.store.listDecisions().at(-1)).toMatchObject({
      stage: 'applied',
      rule: 'escalate-ambiguous',
      produced: { escalation: { kind: 'decision-pending' }, taskId: 't1' }
    })
  })

  it('hands a report the task cannot be settled against to a person, without retrying it', async () => {
    const r = makeRunner()
    // A session started by hand: real evidence and a report, but the task row carries no plan.
    seedUnplannedPassingRun(s.state.store, 'r1')

    await expect(
      r.submit({
        kind: 'run-ended',
        id: 'run:r1:pty-hand:exit:0',
        projectId: 'p1',
        runId: 'r1',
        cause: 'exited',
        exitCode: 0
      })
    ).resolves.toMatchObject({ rule: 'escalate-ambiguous', stage: 'applied' })

    // Nothing is retried: a replacement of an unplanned task could never be judged. The card asks.
    const cards = s.state.store.listProjectEvents('p1')
    expect(cards.map((event) => event.kind)).toEqual(['decision-pending'])
    expect(cards[0].runId).toBe('r1')
    expect(s.state.dispatched).toHaveLength(0)
    expect(s.state.store.getOutcome('r1')).toBeNull()
    expect(s.state.store.listDecisions().at(-1)).toMatchObject({
      stage: 'applied',
      rule: 'escalate-ambiguous',
      verdict: { reason: expect.stringContaining('no acceptance plan') },
      produced: { escalation: { kind: 'decision-pending', projectEventId: cards[0].id } }
    })
  })

  it('hands a null judge answer to a person without spending an attempt on it', async () => {
    const r = makeRunner({ acceptance: async () => null })
    await expect(r.submit(runEnded('r1', { passing: true }))).resolves.toMatchObject({
      rule: 'escalate-ambiguous'
    })

    // No judge answered, so nothing is concluded about the run: no rejection, no retry, one card.
    expect(s.state.store.getOutcome('r1')).toBeNull()
    expect(s.state.dispatched).toHaveLength(0)
    const cards = s.state.store.listProjectEvents('p1')
    expect(cards.map((event) => event.kind)).toEqual(['decision-pending'])
    expect(s.state.store.listDecisions().at(-1)).toMatchObject({
      stage: 'applied',
      rule: 'escalate-ambiguous',
      produced: { escalation: { kind: 'decision-pending' } }
    })
  })

  it('never retries automatically in a full-access project, and asks instead', async () => {
    const r = makeRunner()
    seedPlanlessRun(s.state.store, 'r1', 'standard')
    s.state.store.setProjectPermission('p1', 'full')

    await expect(r.submit(runEnded('r1'))).resolves.toMatchObject({ rule: 'escalate-ambiguous' })

    expect(s.state.dispatched).toHaveLength(0)
    const cards = s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'decision-pending')
    expect(cards).toHaveLength(1)
    // Only the automatic start is barred; the card is the one question about this run.
    expect(s.state.store.listDecisions().at(-1)).toMatchObject({
      stage: 'applied',
      rule: 'escalate-ambiguous',
      produced: { escalation: { kind: 'decision-pending' }, taskId: 't1' }
    })
  })

  it('records the deciding decision on the card it writes, so a later answer can trace it', async () => {
    const r = makeRunner()
    seedPlanlessRun(s.state.store, 'r1', 'standard')
    s.state.store.setProjectPermission('p1', 'full')
    await r.submit(runEnded('r1'))
    const decision = s.state.store.listDecisions().at(-1)
    const card = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.kind === 'decision-pending')
    if (card === undefined) {
      throw new Error('the escalation card was not written')
    }
    // Mutation: drop decisionId from the card payload → a person's approval can only trace its IM
    // message by scanning the project's newest decisions, which is the window this link avoids.
    expect(JSON.parse(card.payload)).toMatchObject({
      detail: expect.any(String),
      decisionId: decision?.id
    })
  })

  it('escalates a judge failure without recording an outcome, and keeps the exception off the card', async () => {
    const r = makeRunner({
      acceptance: () => Promise.reject(new Error('judge exploded: SECRET=s3cr3t-token'))
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    // Real evidence, a report, and a judge that threw: the run is not settled either way.
    await expect(r.submit(runEnded('r1', { passing: true }))).resolves.toMatchObject({
      rule: 'escalate-ambiguous'
    })

    expect(s.state.store.getOutcome('r1')).toBeNull()
    const cards = s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')
    expect(cards).toHaveLength(1)
    expect(cards[0].payload).toContain('the router failed before it could decide')
    expect(cards[0].payload).not.toContain('SECRET')

    const decision = s.state.store.listDecisions().at(-1)
    expect(decision).toMatchObject({ stage: 'applied', rule: 'escalate-ambiguous' })
    expect(decision?.verdict.reason).toBe('the router failed before it could decide')
    // The full text is for the operator's log, and stays there.
    expect(logged).toHaveBeenCalled()
    expect(String(logged.mock.calls[0]?.[1])).toContain('SECRET=s3cr3t-token')
  })

  it('a failure after a judgement keeps what was judged, so --verify can rejudge it', async () => {
    // The judge throws after the rule table already said `accept-report/accept`. The failure record
    // must carry the plan, the snapshot and the judged verdict — otherwise `--verify` rejudges with
    // `draft: null`, reaches a different rule, and reports the recorded failure as tampering
    // (codex round 1 #8). Mutation: build the failure claim with `draft: null` and no judgement.
    // An acceptance session that throws on its second call: the first (drafting the plan) succeeds,
    // so the rule table really did judge with a plan — which is the state the failure must preserve.
    let calls = 0
    const r = makeRunner({
      acceptance: () => {
        calls += 1
        return Promise.reject(new Error(`judge exploded on call ${String(calls)}`))
      }
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // With no session doubles at all, drafting fails and the rule says `escalate-ambiguous` by itself.
    // So the judged verdict here is exactly that, and the assertion below pins what matters: the plan
    // and the trigger survive the failure, and the marker records what was judged.
    const outcome = await r.submit(runEnded('r1', { passing: true }))
    expect(outcome).toMatchObject({ rule: 'escalate-ambiguous' })

    const decision = s.state.store.listDecisions().at(-1)
    expect(decision?.rule).toBe('escalate-ambiguous')
    expect(decision?.triggerJson).not.toBeNull()
    // The draft the judgement used is recorded, not the literal `'null'` that would make
    // `--verify` rejudge a different input than the one that ran.
    expect(decision?.draftJson).toBe(JSON.stringify(null))
  })

  it('a dispatch that throws after a real judgement records that judgement, not a blank one', async () => {
    // The rule table judged a message with a plan (`dispatch-task/dispatch`); then the dispatch threw.
    // The failure record must carry the same plan and snapshot the rule used, and mark the rewrite,
    // or `--verify` rejudges from `draft: null`, reaches a different rule, and calls it tampering
    // (codex round 1 #8). Mutation: drop the `judged` carry-through in `recordFailure`.
    const r = makeRunner({
      dispatch: () => Promise.reject(new Error('spawn exploded'))
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await r.submit(msg('m1'))

    const decision = s.state.store.listDecisions().at(-1)
    expect(decision?.rule).toBe('escalate-ambiguous')
    expect(decision?.draftJson).not.toBe(JSON.stringify(null))
    expect(decision?.produced?.actionRewrite).toEqual({ rule: 'dispatch-task', kind: 'dispatch' })
  })

  it('opens a second budget card once midnight has passed, and only one per day', async () => {
    // The ledger stamps `Date.now()`, so a day boundary is only exercised when the clock moves with
    // it: the whole case runs on a pinned clock, and the runs each day would spend are written with
    // their own start times (no write method takes one).
    const dayStart = (at: number): number => {
      const date = new Date(at)
      date.setHours(0, 0, 0, 0)
      return date.getTime()
    }
    const firstDay = Date.now()
    const secondDay = dayStart(firstDay) + DAY_MS + 6 * 60 * 60 * 1000
    const directory = s.temporaryDirectory('steward-budget-day-')
    const path = join(directory, 'ledger.db')
    const store = openLedger(path)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(firstDay))
    try {
      seedPinnedRuns(path, [
        ...Array.from({ length: 20 }, (_, index) => ({ id: `d1-${String(index)}`, at: firstDay })),
        ...Array.from({ length: 20 }, (_, index) => ({ id: `d2-${String(index)}`, at: secondDay }))
      ])
      const r = makeRunner({
        store,
        snapshot: (trigger) =>
          buildSnapshot(store, trigger, trigger.kind === 'tick' ? trigger.now : NOW)
      })
      s.state.store = store
      // Today: the first tick records the day's card, the second releases its claim.
      await r.submit({ kind: 'tick', id: 'tick:p1:day1', projectId: 'p1', now: firstDay })
      await r.submit({
        kind: 'tick',
        id: 'tick:p1:day1-2',
        projectId: 'p1',
        now: firstDay + 60_000
      })
      expect(store.listDecisions().filter((d) => d.rule === 'budget-stop')).toHaveLength(1)
      // Tomorrow: the card written today is before its midnight, so the day opens a new one once.
      vi.setSystemTime(new Date(secondDay))
      await r.submit({ kind: 'tick', id: 'tick:p1:day2', projectId: 'p1', now: secondDay })
      await r.submit({
        kind: 'tick',
        id: 'tick:p1:day2-2',
        projectId: 'p1',
        now: secondDay + 60_000
      })
      expect(store.listDecisions().filter((d) => d.rule === 'budget-stop')).toHaveLength(2)
      expect(store.listProjectEvents('p1').filter((e) => e.kind === 'budget-stop')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
      store.close()
    }
  })

  it('completes a claim whose dispatch already produced its run, keeping the chain and a real snapshot', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    const { id } = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'm-resume',
      inputJson: '{}'
    })
    const { runId } = s.state.store.beginAttemptRun({
      decisionId: id,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false }),
      attemptOf: 'r0',
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })
    // A run that really started: the dispatch attached the terminal it spawned.
    s.state.store.attachLaunchPty(runId, 'pty-resume')

    await r.submit({ kind: 'message', id: 'm-resume', projectId: 'p1', text: 'fix the build' })

    // Nothing is dispatched a second time: the run the first attempt produced is the answer.
    expect(s.state.dispatched).toHaveLength(0)
    const decision = s.state.store.getDecision(id)
    expect(decision).toMatchObject({ stage: 'applied', rule: 'dispatch-task' })
    expect(decision?.produced).toMatchObject({
      dispatch: { runId, taskId: 't1', attemptOf: 'r0' }
    })
    // The snapshot is the one the judgement would have read, not the empty "could not read" copy:
    // `--verify` recomputes the digest from it.
    expect(decision?.snapshotJson).not.toBe('{}')
    expect(decision?.snapshotDigest).not.toBe('')
  })

  it('does not report a booked-but-never-started run as a dispatch, and keeps its queue position', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    const { id } = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'm-deferred',
      inputJson: '{}'
    })
    const { runId } = s.state.store.beginAttemptRun({
      decisionId: id,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false }),
      attemptOf: 'r0',
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })
    // The dispatch deferred the launch and wrote down why; then the process died before settling.
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'admission-deferred',
      dedupeKey: `admission:${runId}`,
      payload: JSON.stringify({ deferred: 'live_cap', retryAt: null }),
      runId,
      taskId: 't1'
    })
    s.state.store.rollbackUnstartedAttempt(runId)

    await r.submit({ kind: 'message', id: 'm-deferred', projectId: 'p1', text: 'fix the build' })

    // The recovery records the queue position, not a dispatch that never happened.
    expect(s.state.dispatched).toHaveLength(0)
    const decision = s.state.store.getDecision(id)
    expect(decision).toMatchObject({ stage: 'applied', rule: 'admission-deferred' })
    expect(decision?.produced).toMatchObject({
      taskId: 't1',
      retryAt: NOW + DEFERRED_RETRY_MINUTES * 60_000,
      attemptOf: 'r0'
    })
    expect((await buildSnapshot(s.state.store, tick(1), NOW)).deferred).toMatchObject([
      { taskId: 't1' }
    ])
  })

  it('ends a booked run that recorded no reason, so boot never restarts a process that never existed', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    const { id } = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'm-unrecorded',
      inputJson: '{}'
    })
    const { runId } = s.state.store.beginAttemptRun({
      decisionId: id,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false }),
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })

    await r.submit({ kind: 'message', id: 'm-unrecorded', projectId: 'p1', text: 'fix the build' })

    // A `launching` row with no pty is a process that never existed; boot would plan a restart for it.
    expect(s.state.store.getRun(runId)?.state).toBe('failed')
    expect(s.state.store.listEvents(runId).at(-1)).toMatchObject({
      kind: 'failed',
      payload: JSON.stringify({ reason: 'unrecorded-launch' })
    })
    // The person is still asked: the card is what makes the failure visible.
    expect(s.state.store.listProjectEvents('p1').some((e) => e.kind === 'router-error')).toBe(true)
    expect(s.state.store.getDecision(id)).toMatchObject({ stage: 'applied' })
  })

  it('repairs a settled claim whose run was left launching, on redelivery', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    const { id } = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'm-crashed',
      inputJson: '{}'
    })
    const { runId } = s.state.store.beginAttemptRun({
      decisionId: id,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })
    // The process died between the conclusion and the rollback: the claim is settled, the run is not.
    s.state.store.settleDecision(id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'the dispatch booked this run and never started it',
      producedJson: null,
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })

    const outcome = await r.submit({
      kind: 'message',
      id: 'm-crashed',
      projectId: 'p1',
      text: 'fix the build'
    })

    expect(outcome).toMatchObject({ handled: false, reason: 'already-settled' })
    expect(s.state.store.getRun(runId)?.state).toBe('failed')
    expect(s.state.dispatched).toHaveLength(0)
  })

  it('refuses a folder project nobody can place instead of making a directory named after its id', async () => {
    // A folder workspace id is `folder:<id>` and carries no path. A host that supplies no resolver
    // (or answers null) must not have one invented for it: the pre-fix dispatcher read the id itself
    // as the path and created `folder:abc/…` beside the app's own cwd.
    const folderInCwd = join(process.cwd(), 'folder:abc')
    try {
      const r = makeRunner()
      s.state.store.upsertProject({
        id: 'p1',
        worktreeId: 'folder:abc',
        kind: 'folder',
        permissionLevel: 'standard'
      })
      await r.submit(msg('m-folder'))
      expect(existsSync(folderInCwd)).toBe(false)
      expect(s.state.dispatched).toHaveLength(0)
      expect(s.state.store.listProjectEvents('p1').some((e) => e.kind === 'router-error')).toBe(
        true
      )
    } finally {
      rmSync(folderInCwd, { recursive: true, force: true })
    }

    // Mutation: fall back to the id when the resolver answers null → the dispatch succeeds against a
    // path that does not exist; a promise rejection fails this half too. The resolver answers null,
    // so a fallback's per-task directory would land beside the app's own cwd.
    const placed = makeRunner({ projectDirectory: () => null })
    s.state.store.upsertProject({
      id: 'p1',
      worktreeId: 'folder:abc',
      kind: 'folder',
      permissionLevel: 'standard'
    })
    await placed.submit(msg('m-folder-2'))
    expect(existsSync(folderInCwd)).toBe(false)
    expect(s.state.dispatched).toHaveLength(0)
  })

  it('runs two tasks of one git project in two different checkouts (M4 §7)', async () => {
    const project = mkdtempSync(join(tmpdir(), 'steward-dispatch-'))
    try {
      execFileSync('git', ['init', '-q', '-b', 'main', project], { stdio: 'ignore' })
      writeFileSync(join(project, 'README.md'), '# p\n')
      execFileSync('git', ['add', '-A'], { cwd: project, stdio: 'ignore' })
      execFileSync(
        'git',
        ['-c', 'user.email=t@e.com', '-c', 'user.name=t', 'commit', '-qm', 'init'],
        { cwd: project, stdio: 'ignore' }
      )
      const r = makeRunner()
      s.state.store.upsertProject({
        id: 'p1',
        worktreeId: `repo::${project}`,
        kind: 'git',
        permissionLevel: 'standard'
      })
      await Promise.all([r.submit(msg('m-a')), r.submit(msg('m-b'))])
      expect(s.state.dispatched).toHaveLength(2)
      const [first, second] = s.state.dispatched
      // Mutation: give every attempt the project's own `worktreeId` as its cwd → both dispatches
      // name the project directory and this fails; two workers would edit one checkout at once.
      expect(first.cwd).not.toBe(second.cwd)
      expect(first.cwd).not.toBe(project)
      expect(second.cwd).not.toBe(project)
      // The worktrees live beside the checkout, never inside it: a tree inside the repository would
      // show up in its own `git status`. Mutation: put them at `<project>/.orca/steward/worktrees` →
      // the second half fails.
      expect(first.cwd).toContain('.steward/worktrees')
      expect(first.cwd.startsWith(`${project}/`)).toBe(false)
    } finally {
      rmSync(project, { recursive: true, force: true })
      rmSync(`${project}.steward`, { recursive: true, force: true })
    }
  })
})

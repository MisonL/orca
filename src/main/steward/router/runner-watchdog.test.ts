/**
 * The watchdog and the gate, end to end through the router (M4 §6.1 / §8.2, C-M4-22 / C-M4-23). Each
 * case starts from the ledger the watchdog would leave behind and asks the runner what it does next:
 * those two decide whether a person wakes up to a queue that drains or to silence.
 */
import { describe, expect, it } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { evaluate } from './evaluate'
import { DEFERRED_RETRY_MINUTES, hasEnded, reportOf } from './rules'
import * as s from './runner.test-support'
import { seedEndedRun } from './runner-runs.test-support'
import { buildSnapshot } from './snapshot'

const { NOW, makeRunner, seedTask, tick } = s

/**
 * A run the watchdog stopped: in flight while the watchdog decides, settled `failed` by the watchdog
 * itself in the same write that records why — so its exit that follows carries no cause the router
 * could read as the agent's own.
 */
function watchdogEnded(runId: string): RouterTrigger {
  seedTask(s.state.store, 1)
  s.state.store.startRun({
    id: runId,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/w',
    environmentId: '/w',
    ptyId: 'pty-1',
    worktreeId: '/w'
  })
  s.state.store.terminateRunForWatchdog({
    run: { id: runId, projectId: 'p1' },
    at: NOW,
    reason: 'silent',
    detail: 'no event for two hours'
  })
  return {
    kind: 'run-ended',
    id: `run:${runId}:pty-1:exit:137`,
    projectId: 'p1',
    runId,
    // What the daemon reports after the kill: a plain exit, indistinguishable from the agent's own.
    cause: 'exited',
    exitCode: 137
  }
}

describe('a run the watchdog stopped', () => {
  it('is not retried automatically, and the judgement is recorded instead of disappearing', async () => {
    const r = makeRunner()
    const trigger = watchdogEnded('r1')
    // The fact is taken from the ledger, never from the exit's summary.
    expect(buildSnapshot(s.state.store, trigger, NOW).watchdogEnded).toBe(true)
    // The exit proves the process is gone and there is nothing to settle, and the task has an attempt
    // left — every fact the retry rule reads, except who ended the run.
    const snapshot = buildSnapshot(s.state.store, trigger, NOW)
    expect({
      ended: hasEnded(snapshot.targetRun),
      report: reportOf(snapshot),
      attempts: snapshot.tasks[0]?.attemptCount
    }).toEqual({ ended: true, report: null, attempts: 1 })
    expect(evaluate(snapshot, trigger, null)).toMatchObject({ rule: 'wait' })
    expect({
      wd: snapshot.watchdogEnded,
      ev: s.state.store.listEvents('r1').map((e) => e.kind)
    }).toEqual({ wd: true, ev: ['watchdog-terminated'] })
    await r.submit(trigger)
    // Mutation: drop the watchdog hold from `autoRetryAfterFailure` → a replacement is dispatched
    // immediately and the task's last attempt is spent on the same failure.
    expect(s.state.dispatched).toHaveLength(0)
    expect(s.state.store.listTasks()[0].attemptCount).toBe(1)
  })

  it('is retried when a person asks for one', async () => {
    const r = makeRunner()
    watchdogEnded('r1')
    await r.submit({
      kind: 'human-action',
      id: 'human:1:retry-once',
      projectId: 'p1',
      action: 'retry-once',
      targetId: 'r1'
    })
    // Mutation: apply the watchdog hold to a human's retry too → the person cannot restart a task the
    // watchdog stopped, and it is stuck until a plan is re-drafted.
    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.dispatched[0]).toMatchObject({ taskId: 't1', attemptOf: 'r1' })
  })
})

describe('the pause gate at startAttempt', () => {
  it('holds a message, a retry and a queued dispatch while the steward is paused globally', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    s.state.store.setGlobalPauseUntil(NOW + 3_600_000, NOW)
    seedEndedRun('r1', 'exited')
    await r.submit({
      kind: 'run-ended',
      id: 'run:r1:pty-1:exit:0',
      projectId: 'p1',
      runId: 'r1',
      cause: 'exited',
      exitCode: 0
    })
    await r.submit({ kind: 'message', id: 'm1', projectId: 'p1', text: 'fix the build' })
    await r.submit(tick(1))
    // Mutation: move the gate into `evaluate` instead → a paused retry loses its rejection and its
    // queue position, which the two cases below pin down separately.
    expect(s.state.dispatched).toHaveLength(0)
  })

  it('gives a paused retry a queue position due when the pause ends', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    const resumesAt = NOW + 3_600_000
    s.state.store.setGlobalPauseUntil(resumesAt, NOW)
    seedEndedRun('r2', 'exited')
    await r.submit({
      kind: 'run-ended',
      id: 'run:r2:pty-1:exit:0',
      projectId: 'p1',
      runId: 'r2',
      cause: 'exited',
      exitCode: 0
    })
    // Mutation: return the generic backoff instead of the pause's deadline → the retry wakes up while
    // the pause is still on and is refused again every five minutes.
    expect(s.state.store.listDecisions().at(-1)?.produced).toMatchObject({
      taskId: 't1',
      retryAt: resumesAt,
      attemptOf: 'r2'
    })
    expect(resumesAt).toBeGreaterThan(NOW + DEFERRED_RETRY_MINUTES * 60_000)
  })

  it('holds a message on a paused project and starts again once the pause is cleared', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    s.state.store.setProjectAutoPauseUntil('p1', NOW + 60_000, 'auto')
    await r.submit({ kind: 'message', id: 'm1', projectId: 'p1', text: 'fix the build' })
    expect(s.state.dispatched).toHaveLength(0)
    s.state.store.setProjectAutoPauseUntil('p1', null, null)
    await r.submit({ kind: 'message', id: 'm2', projectId: 'p1', text: 'fix the build' })
    expect(s.state.dispatched).toHaveLength(1)
  })

  it('dispatches a queued attempt exactly once after the pause is lifted', async () => {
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
    s.state.store.setGlobalPauseUntil(NOW + 120_000, NOW)
    await r.submit(tick(1))
    expect(s.state.dispatched).toHaveLength(0)
    s.state.store.setGlobalPauseUntil(null, NOW)
    await r.submit(tick(3))
    await r.submit(tick(4))
    // Mutation: spend the queue position on a gated dispatch → either the run starts while paused, or
    // it never starts at all once the pause is over.
    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.dispatched[0]).toMatchObject({ taskId: 't1' })
  })
})

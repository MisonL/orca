/**
 * The watchdog and the gate, end to end through the router (M4 §6.1 / §8.2, C-M4-22 / C-M4-23). Each
 * case starts from the ledger the watchdog would leave behind and asks the runner what it does next:
 * those two decide whether a person wakes up to a queue that drains or to silence.
 */
import { describe, expect, it } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { DEFERRED_RETRY_MINUTES } from './rules'
import * as s from './runner.test-support'
import { seedEndedRun } from './runner-runs.test-support'
import { buildSnapshot } from './snapshot'

const { NOW, makeRunner, seedTask, tick } = s

/**
 * A run the watchdog stopped: in flight while the watchdog decides, settled `failed` by the watchdog
 * itself in the same write that records why — so its exit that follows carries no cause the router
 * could read as the agent's own.
 */
function watchdogEnded(runId: string): Extract<RouterTrigger, { kind: 'run-ended' }> {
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
    detail: 'no event for two hours',
    settle: 'failed'
  })
  return {
    kind: 'run-ended',
    id: `run:${runId}:pty-1:cause:watchdog-terminated`,
    projectId: 'p1',
    runId,
    // C-M4-22 ②: the watchdog's own trigger names the cause, which is the proof the retry path needs
    // when the exit that follows carries nothing provable.
    cause: 'watchdog-terminated',
    exitCode: null
  }
}

describe('a run the watchdog stopped', () => {
  it('follows M3’s failure path: it is retried while attempts remain', async () => {
    const r = makeRunner()
    const trigger = watchdogEnded('r1')
    // The fact is taken from the ledger, never from the exit's summary.
    const snapshot = await buildSnapshot(s.state.store, trigger, NOW)
    expect(snapshot.watchdogEnded).toBe(true)
    expect(snapshot.evidence?.commandEvents).toBeDefined()
    await r.submit(trigger)
    // C-M4-22: the watchdog's kill is the steward's own verdict that the attempt failed, so the M3
    // failure path takes over — one more attempt while MAX_ATTEMPTS allows one.
    // Mutation: hold the retry back for a watchdog kill → nothing is dispatched and the task stalls on
    // a card nobody was asked about.
    expect(s.state.dispatched).toHaveLength(1)
    expect(s.state.dispatched[0]).toMatchObject({ taskId: 't1', attemptOf: 'r1' })
    expect(s.state.store.listTasks()[0].attemptCount).toBe(2)
  })

  it('reads the kill through the label the host really puts on the exit', async () => {
    // Stopping a run closes its terminal, so the exit the router is handed is labelled
    // `operator_close` even though the ledger already holds the watchdog's own record of the kill
    // (measured on macOS, 2026-12-11). The ledger outranks the label: this is still the failure path,
    // retried while an attempt remains, not the operator close that ends the task.
    // Mutation: let the escalation read only the trigger's cause → no retry is dispatched.
    const r = makeRunner()
    // The run was stopped, so the host's pty-exit report labels it `operator_close`; the ledger
    // still holds the watchdog's record of the kill (measured on macOS, 2026-12-11).
    // Keep the ledger the helper seeds (the watchdog record is the proof the snapshot reads).
    const seeded = watchdogEnded('r1')
    const trigger: Extract<RouterTrigger, { kind: 'run-ended' }> = {
      ...seeded,
      id: 'run:r1:pty-1:cause:operator_close',
      cause: 'operator_close',
      exitCode: 0
    }
    await r.submit(trigger)
    expect(s.state.dispatched).toHaveLength(1)
    // The operator close ends a task with a person's question; the watchdog's kill must not borrow it.
    expect(s.state.store.getOutcome('r1')?.outcome).not.toBe('not-verified')
  })

  it('records the kill as a failure, never as an operator close', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 2)
    const trigger = watchdogEnded('r1')
    // An operator close with no report is `not-verified` (escalationOutcome); a watchdog kill must not
    // borrow that mapping — it is the steward's own verdict that the attempt failed.
    await r.submit(trigger)
    const outcome = s.state.store.getOutcome('r1')
    expect({
      ended: s.state.store.getRun('r1')?.state,
      wd: (await buildSnapshot(s.state.store, trigger, NOW)).watchdogEnded
    }).toEqual({ ended: 'failed', wd: true })
    // Mutation: drop the `watchdogEnded` branch in `escalationOutcome` → this stays `undefined`.
    expect(outcome?.runId).toBe('r1')
    expect(outcome?.outcome).not.toBe('not-verified')
  })

  it('offers a person the card once the attempts are spent', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 2)
    const trigger = watchdogEnded('r1')
    await r.submit(trigger)
    // Mutation: suppress the `router-error` card for a watchdog kill → the last failure ends with no
    // question, which is the "stuck, silently" M4 exists to prevent.
    expect(s.state.dispatched).toHaveLength(0)
    expect(
      s.state.store.listProjectEvents('p1').filter((event) => event.kind === 'router-error')
    ).not.toHaveLength(0)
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

  it('holds every automatic path that would create a new attempt', async () => {
    const r = makeRunner()
    seedTask(s.state.store, 1)
    s.state.store.setProjectAutoPauseUntil('p1', NOW + 3_600_000, 'auto')
    // ① a run that exited badly would normally be retried;
    seedEndedRun('r-exit', 'exited')
    await r.submit({
      kind: 'run-ended',
      id: 'run:r-exit:pty-1:exit:1',
      projectId: 'p1',
      runId: 'r-exit',
      cause: 'exited',
      exitCode: 1
    })
    // ② a person asking for one more attempt;
    await r.submit({
      kind: 'human-action',
      id: 'human:7:retry-once',
      projectId: 'p1',
      action: 'retry-once',
      targetId: 'r-exit'
    })
    // ③ an approved dispatch.
    await r.submit({
      kind: 'human-action',
      id: 'human:8:approve-dispatch-once',
      projectId: 'p1',
      action: 'approve-dispatch-once',
      targetId: 't1'
    })
    // Mutation: gate only the `dispatch-task` rule → ① still dispatches, because a retry never reaches
    // that rule.
    expect(s.state.dispatched).toHaveLength(0)
    expect(s.state.store.listRuns({ onlyOpen: true })).toHaveLength(0)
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

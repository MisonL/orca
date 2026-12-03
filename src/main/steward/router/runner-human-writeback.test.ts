import { describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { recordDispatch } from './runner-dispatch-records'
import * as s from './runner.test-support'
import { seedCard } from './runner-runs.test-support'

const { makeRunner, msg, NOW, seedProject, seedRunningRun } = s

/**
 * The `produced` JSON a dispatch decision really carries, written through `recordDispatch` so a
 * shape change in the writer reds this suite instead of silently breaking the reader in production
 * while a hand-built fixture keeps passing.
 */
function dispatchProduced(runId: string, attemptOf: string | null = null): string {
  let produced: unknown
  recordDispatch(
    {
      decisionId: 0,
      // Not a human-action trigger, so `bypassedVeto` answers false without reading the snapshot.
      trigger: { kind: 'message' },
      conclude: (conclusion: { produced?: unknown }) => {
        produced = conclusion.produced
      }
    } as unknown as Parameters<typeof recordDispatch>[0],
    attemptOf === null ? 'dispatch-task' : 'retry-run',
    'seeded',
    {
      input: {
        projectId: 'p1',
        taskId: 't1',
        goal: 'g',
        acceptance: { criteria: ['a'], readonly: false },
        agent: 'claude',
        permission: 'standard',
        worktreeId: '/w',
        cwd: '/w',
        decisionId: 0,
        ...(attemptOf === null ? {} : { attemptOf })
      },
      taskId: 't1',
      goal: 'g',
      acceptance: { criteria: ['a'], readonly: false },
      worktreeId: '/w',
      originKey: null
    },
    {
      ok: true,
      runId,
      ptyId: 'pty-seeded',
      permission: { requested: 'standard', effective: 'default', enforced: false }
    }
  )
  if (produced === undefined) {
    throw new Error('recordDispatch did not conclude a dispatch')
  }
  return JSON.stringify(produced)
}

describe('router runner: human write-back', () => {
  const IM_ORIGIN = 'im:t:a:feishu:c:thread'

  /** The trigger row an IM adapter records before handing the event to the router. */
  function recordImRow(externalId: string): void {
    s.state.store.recordTrigger({
      id: externalId,
      projectId: 'p1',
      source: 'im',
      externalId,
      originKey: IM_ORIGIN,
      summary: 'fix the build',
      state: { kind: 'accepted' },
      at: NOW
    })
  }

  function imTrigger(externalId: string): RouterTrigger {
    return {
      kind: 'external',
      id: externalId,
      projectId: 'p1',
      source: 'im',
      summary: 'fix the build',
      rawRef: { source: 'im', externalId },
      plannedAt: null,
      originKey: IM_ORIGIN
    }
  }

  /**
   * A dispatch decision as the loop writes it: the decision's own `runId` column stays null (only a
   * run-ended trigger fills it), and the run's `started` event names the decision instead. A fixture
   * that fills the column itself hides exactly the production shape the lookup must handle.
   */
  function seedDispatched(triggerId: string, attemptOf: string | null = null) {
    s.seedTask(s.state.store, 1)
    const decision = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId,
      inputJson: '{}'
    })
    const { runId } = s.state.store.beginAttemptRun({
      decisionId: decision.id,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf,
      worktreeId: '/w',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })
    s.state.store.settleDecision(decision.id, {
      rule: attemptOf === null ? 'dispatch-task' : 'retry-run',
      verdictKind: attemptOf === null ? 'dispatch' : 'retry',
      reason: 'ran it',
      producedJson: dispatchProduced(runId, attemptOf),
      snapshotJson: '{}',
      snapshotDigest: 'seeded',
      ruleVersion: 1
    })
    return { decision, runId, taskId: 't1' }
  }

  /** The run's evidence-passed card, as settlement leaves it for a person to answer. */
  function seedEvidenceCard(runId: string, taskId: string): number {
    s.state.store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
    const acceptance = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId,
      runId,
      triggerId: `run-ended:${runId}`,
      inputJson: '{}'
    })
    s.state.store.settleAcceptance({
      decisionId: acceptance.id,
      evidenceJson: '{}',
      outcome: {
        runId,
        taskId,
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: NOW
      }
    })
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'evidence-passed',
      dedupeKey: `evidence:${runId}`,
      runId,
      taskId,
      payload: '{}'
    })
    const card = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === `evidence:${runId}`)
    if (card === undefined) {
      throw new Error('the evidence card was not written')
    }
    return card.id
  }

  it('hands an answered card to the host write-back with its decision and project', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedProject('full')
    await r.submit(msg('m-wb'))
    const decision = s.state.store.listDecisions({ projectId: 'p1' })[0]
    const card = s.state.store.listProjectEvents('p1').find((e) => e.kind === 'decision-pending')
    await r.handleHumanAction({
      action: 'approve-dispatch-once',
      targetId: `event:${String(card?.id)}`,
      decisionId: decision.id
    })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: decision.id,
      action: 'approve-dispatch-once'
    })
  })

  it('resolves the card’s decision for an answer that names none (remote answers)', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedRunningRun(s.state.store, { runId: 'r-resolve', taskId: 't1', lastEventAt: NOW })
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: 'failure:r-resolve',
      runId: 'r-resolve',
      taskId: 't1',
      payload: '{}'
    })
    const card = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === 'failure:r-resolve')
    if (card === undefined) {
      throw new Error('the card was not written')
    }
    const claim = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'im:t:a:feishu:c:thread:m-1',
      inputJson: '{}'
    })
    s.state.store.settleDecision(claim.id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'a card',
      producedJson: JSON.stringify({
        escalation: { projectEventId: card.id, kind: 'router-error' }
      }),
      snapshotJson: '{}',
      snapshotDigest: 'seeded',
      ruleVersion: 1
    })
    await r.handleHumanAction({ action: 'acknowledge', targetId: `event:${String(card.id)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: claim.id,
      action: 'acknowledge'
    })
  })

  it('keeps the answer committed when the write-back fails', async () => {
    const writeBackAnswer = vi.fn(async () => {
      throw new Error('platform is down')
    })
    const r = makeRunner({ writeBackAnswer })
    seedProject('full')
    await r.submit(msg('m-wb-fail'))
    const decision = s.state.store.listDecisions({ projectId: 'p1' })[0]
    const card = s.state.store.listProjectEvents('p1').find((e) => e.kind === 'decision-pending')
    await expect(
      r.handleHumanAction({
        action: 'reject-dispatch',
        targetId: `event:${String(card?.id)}`,
        decisionId: decision.id
      })
    ).resolves.toBeUndefined()
    expect(s.state.store.getProjectEvent(card?.id ?? 0)?.handled).toBe(true)
  })

  it('keeps the answer committed when resolving its decision fails', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedRunningRun(s.state.store, { runId: 'r-broken', taskId: 't1', lastEventAt: NOW })
    const card = seedCard({ runId: 'r-broken', kind: 'router-error' })
    vi.spyOn(s.state.store, 'listDecisions').mockImplementation(() => {
      throw new Error('the ledger is unreadable')
    })
    await expect(
      r.handleHumanAction({ action: 'acknowledge', targetId: `event:${String(card.eventId)}` })
    ).resolves.toBeUndefined()
    expect(s.state.store.getProjectEvent(card.eventId)?.handled).toBe(true)
    expect(writeBackAnswer).not.toHaveBeenCalled()
  })

  it('writes back for a card on a run the loop dispatched from an IM message', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedProject()
    const externalId = `${IM_ORIGIN}:m-production`
    recordImRow(externalId)
    await r.submit(imTrigger(externalId))
    const decision = s.state.store
      .listDecisions({ projectId: 'p1' })
      .find((candidate) => candidate.triggerId === externalId)
    if (decision === undefined) {
      throw new Error('the dispatch decision was not written')
    }
    // The production shape a column filter misses: the run lives in `produced`, not in `runId`.
    expect(decision.runId).toBeNull()
    const runId = decision.produced?.dispatch?.runId
    const taskId = runId === undefined ? null : s.state.store.getRun(runId)?.taskId
    if (runId === undefined || taskId === undefined || taskId === null) {
      throw new Error('the dispatch produced no run')
    }
    const cardId = seedEvidenceCard(runId, taskId)
    await r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(cardId)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: decision.id,
      action: 'accept-output'
    })
  })

  it('finds the run’s dispatch decision outside the recent-decisions window', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedProject()
    const { decision, runId, taskId } = seedDispatched(`${IM_ORIGIN}:m-old`)
    // Bury it: more than the page's 50-decision window, as an active project can.
    for (let index = 0; index < 55; index += 1) {
      const filler = s.state.store.claimTrigger({
        projectId: 'p1',
        taskId: null,
        runId: null,
        triggerId: `filler:${String(index)}`,
        inputJson: '{}'
      })
      s.state.store.settleDecision(filler.id, {
        rule: 'wait',
        verdictKind: 'wait',
        reason: 'nothing to do',
        producedJson: null,
        snapshotJson: '{}',
        snapshotDigest: 'seeded',
        ruleVersion: 1
      })
    }
    const cardId = seedEvidenceCard(runId, taskId)
    await r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(cardId)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: decision.id,
      action: 'accept-output'
    })
  })

  it('follows an approval-started run back to the IM decision that raised its card', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedProject()
    // The IM message was deferred into an approval card: this decision carries the IM trigger.
    const imDecision = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: `${IM_ORIGIN}:m-approval`,
      inputJson: '{}'
    })
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: 'approval-card',
      runId: null,
      taskId: null,
      payload: '{}'
    })
    const approval = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === 'approval-card')
    if (approval === undefined) {
      throw new Error('the approval card was not written')
    }
    s.state.store.settleDecision(imDecision.id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'needs approval',
      producedJson: JSON.stringify({
        escalation: { projectEventId: approval.id, kind: 'router-error' }
      }),
      snapshotJson: '{}',
      snapshotDigest: 'seeded',
      ruleVersion: 1
    })
    // The person approved; the run was dispatched under a human trigger, not the IM one.
    const { runId, taskId } = seedDispatched(`human:${String(approval.id)}:approve-dispatch-once`)
    const cardId = seedEvidenceCard(runId, taskId)
    await r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(cardId)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: imDecision.id,
      action: 'accept-output'
    })
  })

  it('finds the IM decision through the card link past the recent-decisions window', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedProject()
    // The IM decision wrote the approval card; the card records the decision that wrote it, so the
    // answer does not depend on the message still being among the project's newest decisions.
    const imDecision = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: `${IM_ORIGIN}:m-buried-approval`,
      inputJson: '{}'
    })
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: 'buried-approval-card',
      runId: null,
      taskId: null,
      payload: JSON.stringify({ detail: 'needs approval', decisionId: imDecision.id })
    })
    const approval = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === 'buried-approval-card')
    if (approval === undefined) {
      throw new Error('the approval card was not written')
    }
    s.state.store.settleDecision(imDecision.id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'needs approval',
      producedJson: JSON.stringify({
        escalation: { projectEventId: approval.id, kind: 'router-error' }
      }),
      snapshotJson: '{}',
      snapshotDigest: 'seeded',
      ruleVersion: 1
    })
    // The approval answers after the project moved on for more than the page's window.
    for (let index = 0; index < 55; index += 1) {
      const filler = s.state.store.claimTrigger({
        projectId: 'p1',
        taskId: null,
        runId: null,
        triggerId: `buried-filler:${String(index)}`,
        inputJson: '{}'
      })
      s.state.store.settleDecision(filler.id, {
        rule: 'wait',
        verdictKind: 'wait',
        reason: 'nothing to do',
        producedJson: null,
        snapshotJson: '{}',
        snapshotDigest: 'seeded',
        ruleVersion: 1
      })
    }
    const { runId, taskId } = seedDispatched(`human:${String(approval.id)}:approve-dispatch-once`)
    const cardId = seedEvidenceCard(runId, taskId)
    await r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(cardId)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: imDecision.id,
      action: 'accept-output'
    })
  })

  it('answers an old card through the decision that wrote it, past the window', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedProject()
    // The card records its writer, so answering it does not depend on the message still being
    // among the project's newest decisions.
    const imDecision = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: `${IM_ORIGIN}:m-old-card`,
      inputJson: '{}'
    })
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: 'old-approval-card',
      runId: null,
      taskId: null,
      payload: JSON.stringify({ detail: 'needs approval', decisionId: imDecision.id })
    })
    const approval = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === 'old-approval-card')
    if (approval === undefined) {
      throw new Error('the approval card was not written')
    }
    s.state.store.settleDecision(imDecision.id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'needs approval',
      producedJson: JSON.stringify({
        escalation: { projectEventId: approval.id, kind: 'router-error' }
      }),
      snapshotJson: '{}',
      snapshotDigest: 'seeded',
      ruleVersion: 1
    })
    // The project moved on for more than the page's window before the card was answered.
    for (let index = 0; index < 55; index += 1) {
      const filler = s.state.store.claimTrigger({
        projectId: 'p1',
        taskId: null,
        runId: null,
        triggerId: `old-card-filler:${String(index)}`,
        inputJson: '{}'
      })
      s.state.store.settleDecision(filler.id, {
        rule: 'wait',
        verdictKind: 'wait',
        reason: 'nothing to do',
        producedJson: null,
        snapshotJson: '{}',
        snapshotDigest: 'seeded',
        ruleVersion: 1
      })
    }
    await r.handleHumanAction({ action: 'acknowledge', targetId: `event:${String(approval.id)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: imDecision.id,
      action: 'acknowledge'
    })
  })

  it('writes back a stop answered on a watchdog card of an IM-dispatched run', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedProject()
    const externalId = `${IM_ORIGIN}:m-stalled`
    recordImRow(externalId)
    await r.submit(imTrigger(externalId))
    const decision = s.state.store
      .listDecisions({ projectId: 'p1' })
      .find((candidate) => candidate.triggerId === externalId)
    if (decision === undefined) {
      throw new Error('the dispatch decision was not written')
    }
    const runId = decision.produced?.dispatch?.runId
    const taskId = runId === undefined ? null : s.state.store.getRun(runId)?.taskId
    if (runId === undefined || taskId === undefined || taskId === null) {
      throw new Error('the dispatch produced no run')
    }
    // The watchdog writes its alert directly: no escalation decision, no writer link on the card.
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'stalled',
      dedupeKey: `stall:${runId}`,
      runId,
      taskId,
      payload: JSON.stringify({ detail: 'no progress for a while' })
    })
    const card = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === `stall:${runId}`)
    if (card === undefined) {
      throw new Error('the stall card was not written')
    }
    await r.handleHumanAction({ action: 'stop-run', targetId: `event:${String(card.id)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: decision.id,
      action: 'stop-run'
    })
  })

  it('follows a retry back to the IM decision of the run it replaced', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedProject()
    const first = seedDispatched(`${IM_ORIGIN}:m-retried`)
    // The first attempt failed; its card asks the person whether to retry.
    s.state.store.finishRun(first.runId, 'failed', NOW, {
      kind: 'finished',
      payload: '{}',
      at: NOW
    })
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: `failure:${first.runId}`,
      runId: first.runId,
      taskId: first.taskId,
      payload: '{}'
    })
    const failure = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === `failure:${first.runId}`)
    if (failure === undefined) {
      throw new Error('the failure card was not written')
    }
    // The retry dispatches under a human trigger and replaces the IM-dispatched run.
    const retry = seedDispatched(`human:${String(failure.id)}:retry-once`, first.runId)
    const cardId = seedEvidenceCard(retry.runId, retry.taskId)
    await r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(cardId)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: first.decision.id,
      action: 'accept-output'
    })
  })
})

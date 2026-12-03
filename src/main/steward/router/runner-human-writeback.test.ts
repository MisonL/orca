import { describe, expect, it, vi } from 'vitest'
import { recordDispatch } from './runner-dispatch-records'
import * as s from './runner.test-support'
import { seedCard, seedEndedRun } from './runner-runs.test-support'

const { makeRunner, msg, NOW, seedProject, seedRunningRun } = s

/**
 * The `produced` JSON a dispatch decision really carries, written through `recordDispatch` so a
 * shape change in the writer reds this suite instead of silently breaking the reader in production
 * while a hand-built fixture keeps passing.
 */
function dispatchProduced(runId: string): string {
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
    'dispatch-task',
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
        decisionId: 0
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
      runId: 'r-resolve',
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

  it("falls back to the run's IM dispatch decision when the card has no escalation link", async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedEndedRun('r-origin', 'exited')
    const dispatchDecision = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r-origin',
      triggerId: 'im:t:a:feishu:c:thread:m-origin',
      inputJson: '{}'
    })
    s.state.store.settleDecision(dispatchDecision.id, {
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      reason: 'ran it',
      producedJson: dispatchProduced('r-origin'),
      snapshotJson: '{}',
      snapshotDigest: 'seeded',
      ruleVersion: 1
    })
    const acceptance = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r-origin',
      triggerId: 'run-ended:r-origin',
      inputJson: '{}'
    })
    s.state.store.settleAcceptance({
      decisionId: acceptance.id,
      evidenceJson: '{}',
      outcome: {
        runId: 'r-origin',
        taskId: 't1',
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: NOW
      }
    })
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'evidence-passed',
      dedupeKey: 'evidence:r-origin',
      runId: 'r-origin',
      taskId: 't1',
      payload: '{}'
    })
    const card = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === 'evidence:r-origin')
    if (card === undefined) {
      throw new Error('the card was not written')
    }
    await r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(card.id)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: dispatchDecision.id,
      action: 'accept-output'
    })
  })

  it('follows an approval-started run back to the IM decision that raised its card', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedEndedRun('r-approved', 'exited')
    // The IM message was deferred into an approval card: this decision carries the IM trigger.
    const imDecision = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'im:t:a:feishu:c:thread:m-approval',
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
    const humanDecision = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r-approved',
      triggerId: `human:${String(approval.id)}:approve-dispatch-once`,
      inputJson: '{}'
    })
    s.state.store.settleDecision(humanDecision.id, {
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      reason: 'approved',
      producedJson: dispatchProduced('r-approved'),
      snapshotJson: '{}',
      snapshotDigest: 'seeded',
      ruleVersion: 1
    })
    const acceptance = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r-approved',
      triggerId: 'run-ended:r-approved',
      inputJson: '{}'
    })
    s.state.store.settleAcceptance({
      decisionId: acceptance.id,
      evidenceJson: '{}',
      outcome: {
        runId: 'r-approved',
        taskId: 't1',
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: NOW
      }
    })
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'evidence-passed',
      dedupeKey: 'evidence:r-approved',
      runId: 'r-approved',
      taskId: 't1',
      payload: '{}'
    })
    const card = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === 'evidence:r-approved')
    if (card === undefined) {
      throw new Error('the evidence card was not written')
    }
    await r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(card.id)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: imDecision.id,
      action: 'accept-output'
    })
  })

  it('finds the run’s dispatch decision outside the recent-decisions window', async () => {
    const writeBackAnswer = vi.fn(async () => {})
    const r = makeRunner({ writeBackAnswer })
    seedEndedRun('r-old', 'exited')
    const dispatchDecision = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r-old',
      triggerId: 'im:t:a:feishu:c:thread:m-old',
      inputJson: '{}'
    })
    s.state.store.settleDecision(dispatchDecision.id, {
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      reason: 'ran it',
      producedJson: JSON.stringify({
        dispatch: {
          runId: 'r-old',
          taskId: 't1',
          goal: 'g',
          readonly: false,
          agent: 'claude',
          worktreeId: '/w',
          permission: { requested: 'standard', effective: 'default', enforced: false }
        }
      }),
      snapshotJson: '{}',
      snapshotDigest: 'seeded',
      ruleVersion: 1
    })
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
    const acceptance = s.state.store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r-old',
      triggerId: 'run-ended:r-old',
      inputJson: '{}'
    })
    s.state.store.settleAcceptance({
      decisionId: acceptance.id,
      evidenceJson: '{}',
      outcome: {
        runId: 'r-old',
        taskId: 't1',
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: NOW
      }
    })
    s.state.store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'evidence-passed',
      dedupeKey: 'evidence:r-old',
      runId: 'r-old',
      taskId: 't1',
      payload: '{}'
    })
    const card = s.state.store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === 'evidence:r-old')
    if (card === undefined) {
      throw new Error('the evidence card was not written')
    }
    await r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(card.id)}` })
    expect(writeBackAnswer).toHaveBeenCalledWith({
      decisionId: dispatchDecision.id,
      action: 'accept-output'
    })
  })
})

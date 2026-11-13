import { describe, expect, it, vi } from 'vitest'
import { SENSITIVE_PLACEHOLDER } from '../../shared/steward-decision-view'
import {
  getLedgerMock,
  handlerFor,
  loadHandlers,
  makeLedger,
  project,
  projectEvent,
  routerMock as getRouterActionsMock,
  sendToTrustedUIRendererMock
} from './steward-test-support'

/**
 * M3's three channels (R11-7, R11-8): the masked decisions read, the message entry with its fresh id,
 * the one answer path every card action goes through, and the two refusals that never carry an
 * exception across IPC. The M2 channels keep their own suite.
 */
describe('steward M3 channels', () => {
  const SECRET = 'shoot the moon'

  function decisionRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 7,
      at: 1_760_000_000_000,
      projectId: 'project-1',
      taskId: 'task-1',
      runId: 'run-1',
      triggerId: 'message:m1',
      stage: 'applied',
      rule: 'dispatch-task',
      verdict: { kind: 'dispatch', reason: `${SECRET} now` },
      input: { message: `please ${SECRET}`, runIds: ['run-1'], taskIds: ['task-1'] },
      produced: {
        dispatch: {
          runId: 'run-1',
          taskId: 'task-1',
          goal: `do ${SECRET}`,
          readonly: false,
          agent: 'claude',
          worktreeId: 'repo::/repo',
          permission: { requested: 'standard', effective: 'acceptEdits', enforced: false }
        }
      },
      snapshotJson: JSON.stringify({ message: SECRET }),
      snapshotDigest: 'a'.repeat(64),
      ruleVersion: 1,
      ...overrides
    }
  }

  function router(overrides: Record<string, unknown> = {}) {
    return {
      submit: vi.fn(async (trigger: { id: string }) => ({ id: trigger.id })),
      handleHumanAction: vi.fn(async () => undefined),
      ...overrides
    }
  }

  it('masks recorded text by default and hides the snapshot copy', async () => {
    const ledger = makeLedger({ listDecisions: vi.fn(() => [decisionRow()]) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listDecisions')(null, {})) as {
      decisions: Record<string, unknown>[]
    }

    expect(JSON.stringify(result)).not.toContain(SECRET)
    // The exact key set: a field added to the view (or one that must never cross IPC) is a test
    // change on purpose, so `vetoed` and `escalated` are pinned and `snapshotJson` stays absent.
    expect(result.decisions[0]).toEqual({
      id: 7,
      at: 1_760_000_000_000,
      projectId: 'project-1',
      taskId: 'task-1',
      runId: 'run-1',
      triggerId: 'message:m1',
      stage: 'applied',
      rule: 'dispatch-task',
      verdict: { kind: 'dispatch', reason: expect.any(String) },
      vetoed: false,
      escalated: false,
      input: { message: expect.any(String), runIds: ['run-1'], taskIds: ['task-1'] },
      produced: {
        dispatch: {
          runId: 'run-1',
          taskId: 'task-1',
          goal: expect.any(String),
          readonly: false,
          agent: 'claude',
          worktreeId: 'repo::/repo',
          permission: { requested: 'standard', effective: 'acceptEdits', enforced: false }
        }
      },
      ruleVersion: 1,
      snapshotDigest: 'a'.repeat(64)
    })
    expect(ledger.listDecisions).toHaveBeenCalledWith({ limit: 50 })
  })

  it('prints the text verbatim only when includeSensitive is true', async () => {
    getLedgerMock.mockReturnValue(makeLedger({ listDecisions: vi.fn(() => [decisionRow()]) }))
    await loadHandlers()

    const result = (await handlerFor('steward:listDecisions')(null, {
      includeSensitive: true
    })) as { decisions: Record<string, unknown>[] }

    expect(JSON.stringify(result)).toContain(SECRET)
    expect(result.decisions[0]).not.toHaveProperty('snapshotJson')
  })

  it('scopes by project and caps the limit at fifty', async () => {
    const ledger = makeLedger({ listDecisions: vi.fn(() => []) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    await handlerFor('steward:listDecisions')(null, { projectId: 'project-1', limit: 5 })
    expect(ledger.listDecisions).toHaveBeenCalledWith({ projectId: 'project-1', limit: 5 })

    await handlerFor('steward:listDecisions')(null, { limit: 500 })
    expect(ledger.listDecisions).toHaveBeenLastCalledWith({ limit: 50 })
  })

  it('refuses a malformed listDecisions request', async () => {
    const ledger = makeLedger({ listDecisions: vi.fn(() => []) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    for (const args of [
      { projectId: '  ' },
      { limit: -1 },
      { limit: 1.5 },
      { limit: '10' },
      { includeSensitive: 'yes' }
    ]) {
      expect(await handlerFor('steward:listDecisions')(null, args)).toEqual({
        error: { code: 'steward_invalid_input' }
      })
    }
    expect(ledger.listDecisions).not.toHaveBeenCalled()
  })

  it('answers listDecisions with the ledger code when the ledger is closed', async () => {
    getLedgerMock.mockReturnValue(null)
    await loadHandlers()
    expect(await handlerFor('steward:listDecisions')(null, {})).toEqual({
      error: { code: 'steward_ledger_unavailable' }
    })
  })

  it('hands a message to the router with a fresh id every time', async () => {
    const ledger = makeLedger({ getProject: vi.fn(() => project()) })
    getLedgerMock.mockReturnValue(ledger)
    const handle = router()
    getRouterActionsMock.mockReturnValue(handle)
    await loadHandlers()

    expect(
      await handlerFor('steward:submitMessage')(null, { projectId: 'project-1', text: '  do it  ' })
    ).toEqual({ ok: true })
    expect(
      await handlerFor('steward:submitMessage')(null, { projectId: 'project-1', text: 'do it' })
    ).toEqual({ ok: true })

    const first = handle.submit.mock.calls[0]?.[0] as Record<string, unknown>
    const second = handle.submit.mock.calls[1]?.[0] as Record<string, unknown>
    expect(first).toMatchObject({ kind: 'message', projectId: 'project-1', text: '  do it  ' })
    // Sending the same words twice is two requests, not a redelivery.
    expect(first['id']).not.toBe(second['id'])
    expect(String(first['id'])).toMatch(/^message:project-1:.+/)
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledWith('steward:changed', {
      scope: 'project',
      projectId: 'project-1'
    })
  })

  it('tells a person the message was not judged when the judgement itself throws', async () => {
    const ledger = makeLedger({ getProject: vi.fn(() => project()) })
    getLedgerMock.mockReturnValue(ledger)
    const handle = router()
    handle.submit.mockRejectedValue(new Error('SECRET=judge-down'))
    getRouterActionsMock.mockReturnValue(handle)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await loadHandlers()

    // The exception text stays in the main log; the renderer only learns the class of failure.
    expect(
      await handlerFor('steward:submitMessage')(null, { projectId: 'project-1', text: 'hello' })
    ).toEqual({ error: { code: 'steward_action_refused' } })
    expect(logged.mock.calls.some((call) => String(call[1]).includes('SECRET=judge-down'))).toBe(
      true
    )
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
  })

  it('refuses a blank message, an unknown project and a closed router', async () => {
    const ledger = makeLedger({ getProject: vi.fn(() => null) })
    getLedgerMock.mockReturnValue(ledger)
    const handle = router()
    getRouterActionsMock.mockReturnValue(handle)
    await loadHandlers()

    expect(
      await handlerFor('steward:submitMessage')(null, { projectId: 'project-1', text: '   ' })
    ).toEqual({ error: { code: 'steward_invalid_input' } })
    expect(
      await handlerFor('steward:submitMessage')(null, { projectId: 'missing', text: 'hello' })
    ).toEqual({ error: { code: 'steward_project_not_found' } })

    getRouterActionsMock.mockReturnValue(null)
    getLedgerMock.mockReturnValue(makeLedger({ getProject: vi.fn(() => project()) }))
    expect(
      await handlerFor('steward:submitMessage')(null, { projectId: 'project-1', text: 'hello' })
    ).toEqual({ error: { code: 'steward_router_unavailable' } })
    expect(handle.submit).not.toHaveBeenCalled()
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
  })

  it('routes an answer through the router and pushes the card’s own project', async () => {
    const ledger = makeLedger({
      getProjectEvent: vi.fn(() => projectEvent({ id: 7, projectId: 'project-2' }))
    })
    getLedgerMock.mockReturnValue(ledger)
    const handle = router()
    getRouterActionsMock.mockReturnValue(handle)
    await loadHandlers()

    expect(
      await handlerFor('steward:humanAction')(null, {
        action: 'redo-output',
        targetId: 'event:7',
        feedback: 'try again'
      })
    ).toEqual({ ok: true })
    expect(handle.handleHumanAction).toHaveBeenCalledWith({
      action: 'redo-output',
      targetId: 'event:7',
      feedback: 'try again'
    })
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledWith('steward:changed', {
      scope: 'project',
      projectId: 'project-2'
    })
  })

  it('reads the project off a bare numeric card id too, and never guesses for another target', async () => {
    const ledger = makeLedger({
      getProjectEvent: vi.fn(() => projectEvent({ id: 9, projectId: 'project-3' }))
    })
    getLedgerMock.mockReturnValue(ledger)
    getRouterActionsMock.mockReturnValue(router())
    await loadHandlers()

    expect(
      await handlerFor('steward:humanAction')(null, { action: 'acknowledge', targetId: '9' })
    ).toEqual({ ok: true })
    expect(sendToTrustedUIRendererMock).toHaveBeenLastCalledWith('steward:changed', {
      scope: 'project',
      projectId: 'project-3'
    })

    expect(
      await handlerFor('steward:humanAction')(null, { action: 'stop-run', targetId: 'run-1' })
    ).toEqual({ ok: true })
    // A run-scoped target names no project here: the push says `run`, it does not invent a project.
    expect(sendToTrustedUIRendererMock).toHaveBeenLastCalledWith('steward:changed', {
      scope: 'run'
    })
  })

  it('refuses a malformed answer and an answer with no router', async () => {
    getLedgerMock.mockReturnValue(makeLedger())
    const handle = router()
    await loadHandlers()

    for (const args of [
      { action: 'nuke', targetId: 'event:7' },
      { action: 'acknowledge', targetId: '' },
      { action: 'acknowledge' },
      { action: 'redo-output', targetId: 'event:7', feedback: 5 },
      { action: 'acknowledge', targetId: 'event:7', decisionId: 0 }
    ]) {
      expect(await handlerFor('steward:humanAction')(null, args)).toEqual({
        error: { code: 'steward_invalid_input' }
      })
    }

    getRouterActionsMock.mockReturnValue(null)
    expect(
      await handlerFor('steward:humanAction')(null, { action: 'acknowledge', targetId: 'event:7' })
    ).toEqual({ error: { code: 'steward_router_unavailable' } })
    expect(handle.handleHumanAction).not.toHaveBeenCalled()
  })

  it('reports a refused action as a code, keeping the exception text in the main log', async () => {
    getLedgerMock.mockReturnValue(
      makeLedger({ getProjectEvent: vi.fn(() => projectEvent({ id: 7 })) })
    )
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const refused = router({
      handleHumanAction: vi.fn(async () => {
        throw new Error(
          `steward router refuses acknowledge for card 7: it is a note card — ${SECRET}`
        )
      })
    })
    getRouterActionsMock.mockReturnValue(refused)
    await loadHandlers()

    const result = await handlerFor('steward:humanAction')(null, {
      action: 'acknowledge',
      targetId: 'event:7'
    })

    expect(result).toEqual({ error: { code: 'steward_action_refused' } })
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(String(consoleError.mock.calls)).toContain('steward router refuses acknowledge')
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('reports a message the router failed to judge the same way', async () => {
    getLedgerMock.mockReturnValue(makeLedger({ getProject: vi.fn(() => project()) }))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    getRouterActionsMock.mockReturnValue(
      router({
        submit: vi.fn(async () => {
          throw new Error('the ledger is locked')
        })
      })
    )
    await loadHandlers()

    expect(
      await handlerFor('steward:submitMessage')(null, { projectId: 'project-1', text: 'hello' })
    ).toEqual({ error: { code: 'steward_action_refused' } })
    consoleError.mockRestore()
  })

  it('answers ok when the card’s project cannot be read after the answer landed', async () => {
    getLedgerMock.mockReturnValue(
      makeLedger({
        getProjectEvent: vi.fn(() => {
          throw new Error('the ledger closed mid-read')
        })
      })
    )
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    getRouterActionsMock.mockReturnValue(router())
    await loadHandlers()

    // The answer is already recorded; a failed project lookup must not turn it into a rejection.
    expect(
      await handlerFor('steward:humanAction')(null, { action: 'acknowledge', targetId: 'event:7' })
    ).toEqual({ ok: true })
    expect(sendToTrustedUIRendererMock).toHaveBeenLastCalledWith('steward:changed', {
      scope: 'run'
    })
    consoleError.mockRestore()
  })
})

/**
 * Task 11B: the ledger read by task (R11B-1), the run outcomes (R11B-2) and the run's `attemptOf`
 * on the existing runs read (R11B-3). The read side adds two channels and one field; every refusal
 * is a code, never a throw.
 */
describe('steward M3 task and outcome reads', () => {
  const SECRET_GOAL = 'shoot the moon'
  const SECRET_EVIDENCE = 'the acceptance text verbatim'

  function taskRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'task-1',
      projectId: 'project-1',
      goal: `please ${SECRET_GOAL}`,
      acceptance: `criterion: ${SECRET_GOAL}`,
      state: 'running',
      createdAt: 1_000,
      attemptCount: 2,
      acceptanceJson: JSON.stringify({ criteria: [SECRET_GOAL], readonly: false }),
      parentTaskId: null,
      handledAt: null,
      ...overrides
    }
  }

  function outcomeRow(overrides: Record<string, unknown> = {}) {
    return {
      runId: 'run-1',
      taskId: 'task-1',
      outcome: 'accepted',
      evidenceJson: JSON.stringify({ conclusion: SECRET_EVIDENCE }),
      decidedBy: 'human',
      at: 2_000,
      ...overrides
    }
  }

  it('masks the goal by default and keeps the acceptance text off the wire', async () => {
    const ledger = makeLedger({
      listTasks: vi.fn(() => [taskRow(), taskRow({ id: 'task-2', projectId: 'project-2' })])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listTasks')(null, {})) as {
      tasks: Record<string, unknown>[]
    }

    expect(JSON.stringify(result)).not.toContain(SECRET_GOAL)
    expect(result.tasks.map((task) => task['projectId'])).toEqual(['project-1', 'project-2'])
    // The exact key set: a field added to the view — or one that must never cross IPC — is a test
    // change on purpose.
    expect(result.tasks[0]).toEqual({
      id: 'task-1',
      projectId: 'project-1',
      state: 'running',
      createdAt: 1_000,
      attemptCount: 2,
      summary: SENSITIVE_PLACEHOLDER
    })
    for (const forbidden of ['acceptance', 'acceptanceJson', 'parentTaskId', 'handledAt', 'goal']) {
      expect(result.tasks[0]).not.toHaveProperty(forbidden)
    }
  })

  it('hands the goal over verbatim only when includeSensitive is true', async () => {
    getLedgerMock.mockReturnValue(makeLedger({ listTasks: vi.fn(() => [taskRow()]) }))
    await loadHandlers()

    const result = (await handlerFor('steward:listTasks')(null, {
      includeSensitive: true
    })) as { tasks: Record<string, unknown>[] }

    expect(result.tasks[0]?.['summary']).toBe(`please ${SECRET_GOAL}`)
    expect(result.tasks[0]).not.toHaveProperty('acceptance')
  })

  it('scopes the task read by project and refuses a malformed request', async () => {
    const ledger = makeLedger({
      listTasks: vi.fn(() => [taskRow({ projectId: 'project-2' })])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listTasks')(null, { projectId: 'project-1' })) as {
      tasks: unknown[]
    }
    expect(result.tasks).toEqual([])

    for (const args of [{ projectId: '  ' }, { projectId: 5 }, { includeSensitive: 'yes' }]) {
      expect(await handlerFor('steward:listTasks')(null, args)).toEqual({
        error: { code: 'steward_invalid_input' }
      })
    }
  })

  it('reads outcomes by run id, ignoring unknown ids and never carrying the evidence', async () => {
    const ledger = makeLedger({
      getOutcome: vi.fn((runId: string) => (runId === 'run-1' ? outcomeRow() : null))
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = await handlerFor('steward:listOutcomes')(null, {
      runIds: ['run-1', 'run-missing', 'run-1']
    })

    expect(result).toEqual({
      outcomes: [{ runId: 'run-1', outcome: 'accepted', decidedBy: 'human', at: 2_000 }]
    })
    expect(JSON.stringify(result)).not.toContain(SECRET_EVIDENCE)
    expect(JSON.stringify(result)).not.toContain('evidenceJson')
    expect(ledger.getOutcome).toHaveBeenCalledTimes(2)
  })

  it('refuses an outcome read above two hundred runs or with a malformed id', async () => {
    const ledger = makeLedger({ getOutcome: vi.fn(() => null) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const tooMany = Array.from({ length: 201 }, (_, index) => `run-${String(index)}`)
    for (const args of [
      { runIds: tooMany },
      { runIds: 'run-1' },
      { runIds: [''] },
      { runIds: ['  '] },
      { runIds: [7] }
    ]) {
      expect(await handlerFor('steward:listOutcomes')(null, args)).toEqual({
        error: { code: 'steward_invalid_input' }
      })
    }
    expect(ledger.getOutcome).not.toHaveBeenCalled()

    // An empty request is a valid "nothing to ask about", and two hundred is the cap, not one past it.
    expect(await handlerFor('steward:listOutcomes')(null, { runIds: [] })).toEqual({
      outcomes: []
    })
    const atCap = Array.from({ length: 200 }, (_, index) => `run-${String(index)}`)
    expect(await handlerFor('steward:listOutcomes')(null, { runIds: atCap })).toEqual({
      outcomes: []
    })
  })

  it('answers listTasks and listOutcomes with the ledger code when the ledger is closed', async () => {
    getLedgerMock.mockReturnValue(null)
    await loadHandlers()

    expect(await handlerFor('steward:listTasks')(null, {})).toEqual({
      error: { code: 'steward_ledger_unavailable' }
    })
    expect(await handlerFor('steward:listOutcomes')(null, { runIds: ['run-1'] })).toEqual({
      error: { code: 'steward_ledger_unavailable' }
    })
  })
})

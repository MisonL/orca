import { describe, expect, it, vi } from 'vitest'
import {
  CHANNELS,
  getLedgerMock,
  handleHandlers,
  handlerFor,
  loadHandlers,
  makeLedger,
  project,
  projectEvent,
  runEvent,
  runSummary,
  sendToTrustedUIRendererMock
} from './steward-test-support'

describe('registerStewardHandlers', () => {
  it('registers every steward channel by its exact name', async () => {
    await loadHandlers()

    expect([...handleHandlers.keys()].sort()).toEqual([...CHANNELS].sort())
  })

  it('hands each run’s attemptOf through (R11B-3), null for a task’s first attempt', async () => {
    const ledger = makeLedger({
      listRuns: vi.fn(() => [
        runSummary({ id: 'run-2', attemptOf: 'run-1' }),
        runSummary({ id: 'run-1', attemptOf: null })
      ]),
      getRun: vi.fn(() => runSummary({ id: 'run-2', attemptOf: 'run-1' }))
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const listed = (await handlerFor('steward:listRuns')(null, {})) as {
      runs: Record<string, unknown>[]
    }
    // Sensitive launch fields stay out; `attemptOf` is a run id, a fact, so it always crosses.
    expect(listed.runs.map((run) => run['attemptOf'])).toEqual(['run-1', null])
    expect(listed.runs[0]).not.toHaveProperty('launchCommand')

    const one = (await handlerFor('steward:getRun')(null, { runId: 'run-2' })) as {
      run: Record<string, unknown>
    }
    expect(one.run['attemptOf']).toBe('run-1')
  })

  it('answers a structured error, never a throw, when the ledger is not booted', async () => {
    getLedgerMock.mockReturnValue(null)
    await loadHandlers()

    const calls: [string, unknown][] = [
      ['steward:listProjects', undefined],
      ['steward:listProjectEvents', { projectId: 'project-1' }],
      ['steward:listRuns', {}],
      ['steward:getRun', { runId: 'run-1' }],
      ['steward:setProjectPermission', { projectId: 'project-1', level: 'standard' }],
      ['steward:addNote', { projectId: 'project-1', text: 'hello' }],
      ['steward:setDecisionHandled', { runId: 'run-1', handled: true }]
    ]

    for (const [channel, args] of calls) {
      expect(await handlerFor(channel)(null, args)).toEqual({
        error: { code: 'steward_ledger_unavailable' }
      })
    }
  })

  it('lists projects exactly as the ledger holds them', async () => {
    const ledger = makeLedger({
      listProjects: vi.fn(() => [
        project({ id: 'project-1', createdAt: 900 }),
        project({ id: 'project-2', kind: 'folder', permissionLevel: 'full', createdAt: 500 })
      ])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(await handlerFor('steward:listProjects')(null)).toEqual({
      projects: [
        {
          id: 'project-1',
          worktreeId: 'repo::/repo',
          kind: 'git',
          permissionLevel: 'standard',
          createdAt: 900
        },
        {
          id: 'project-2',
          worktreeId: 'repo::/repo',
          kind: 'folder',
          permissionLevel: 'full',
          createdAt: 500
        }
      ]
    })
  })

  it('strips the four sensitive run fields from listRuns unless the caller opts in', async () => {
    const ledger = makeLedger({ listRuns: vi.fn(() => [runSummary()]) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listRuns')(null, {})) as {
      runs: Record<string, unknown>[]
    }

    expect(result).toEqual({
      runs: [
        {
          id: 'run-1',
          state: 'running',
          taskId: 'task-1',
          projectId: 'project-1',
          ptyId: 'pty-1',
          worktreeId: 'repo::/repo',
          cwd: '/repo',
          updatedAt: 2_000,
          startedAt: 1_000,
          endedAt: null,
          handled: false,
          exit: null,
          attemptOf: null
        }
      ],
      unpricedEndedRuns: 0,
      budgetBasis: null
    })
    expect(result.runs[0]).not.toHaveProperty('agentCommand')
    expect(result.runs[0]).not.toHaveProperty('agentArgs')
    expect(result.runs[0]).not.toHaveProperty('agentEnv')
    expect(result.runs[0]).not.toHaveProperty('launchCommand')
    expect(ledger.listRuns).toHaveBeenCalledWith({ onlyOpen: false })
  })

  it('counts ended runs the ledger never priced (M4 §9)', async () => {
    const ledger = makeLedger({
      listRuns: vi.fn(() => [
        runSummary({ id: 'priced', endedAt: 2000 }),
        runSummary({ id: 'late-same-ms', endedAt: 2000 }),
        runSummary({ id: 'unpriced', endedAt: 2000 }),
        runSummary({ id: 'unpriced-null', endedAt: 2000 }),
        runSummary({ id: 'unpriced-claimless', endedAt: 2000 }),
        runSummary({ id: 'open', endedAt: null })
      ]),
      // Money that moved at the estimate stays unpriced even when the row landed in the very same
      // millisecond as the settlement: timestamps cannot order them, the figures can. 'late-same-ms'
      // settled at its estimate 2 while its row says 1; 'priced' settled at the row's own figure.
      // Every named sample carries a reservation: a run that claimed no budget has no money that
      // settled at an estimate, and must not be counted. 'unpriced-claimless' is that run.
      reservationOf: vi.fn((runId: string) =>
        runId === 'late-same-ms'
          ? { estimatedUsd: 2, settledAt: 3000 }
          : runId === 'priced'
            ? { estimatedUsd: 1, settledAt: 3000 }
            : runId === 'unpriced-claimless'
              ? null
              : { estimatedUsd: 2, settledAt: 3000 }
      ),
      getRunCost: vi.fn((runId: string) =>
        runId === 'priced'
          ? { runId, estimatedUsd: 1, source: 'session', at: 2500 }
          : runId === 'late-same-ms'
            ? { runId, estimatedUsd: 1, source: 'session', at: 3000 }
            : runId === 'unpriced-null'
              ? { runId, estimatedUsd: null, source: 'session', at: 2500 }
              : null
      )
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listRuns')(null, {})) as {
      unpricedEndedRuns: number
    }

    // Mutation: judge pricing by row presence → the null-price row settles at the estimate but is
    // not named; fall back to timestamp ordering → the same-millisecond late row reads as priced.
    expect(result.unpricedEndedRuns).toBe(3)
  })

  it('hands the basis the judging host recorded to the briefing (M4 §9)', async () => {
    const ledger = makeLedger({
      listRuns: vi.fn(() => [runSummary()]),
      budgetBasis: vi.fn(() => 'run-count' as const)
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listRuns')(null, {})) as {
      budgetBasis: string | null
    }
    // Mutation: answer a fixed 'session' → an orcad-hosted ledger claims dollar pricing it cannot do.
    expect(result.budgetBasis).toBe('run-count')
  })

  it('includes the sensitive run fields when includeSensitive is true', async () => {
    const ledger = makeLedger({ listRuns: vi.fn(() => [runSummary()]) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listRuns')(null, { includeSensitive: true })) as {
      runs: Record<string, unknown>[]
    }

    expect(result.runs[0]).toMatchObject({
      agentCommand: '/usr/bin/claude',
      agentArgs: '--dangerously-skip-permissions',
      agentEnv: { ANTHROPIC_API_KEY: 'sk-secret' },
      launchCommand: 'claude --dangerously-skip-permissions --model sonnet'
    })
  })

  it('filters listRuns by project in the main process and caps the result', async () => {
    const ledger = makeLedger({
      listRuns: vi.fn(() => [
        runSummary({ id: 'run-a', projectId: 'project-1', updatedAt: 300 }),
        runSummary({ id: 'run-b', projectId: 'project-2', updatedAt: 200 }),
        runSummary({ id: 'run-c', projectId: 'project-1', updatedAt: 100 })
      ])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listRuns')(null, {
      projectId: 'project-1',
      onlyOpen: true,
      limit: 1
    })) as { runs: { id: string }[] }

    expect(result.runs.map((run) => run.id)).toEqual(['run-a'])
    expect(ledger.listRuns).toHaveBeenCalledWith({ onlyOpen: true })
  })

  it('answers the whole pending set with onlyPending, ignoring limit and onlyOpen', async () => {
    const ledger = makeLedger({
      listRuns: vi.fn(() => [
        runSummary({ id: 'run-busy', state: 'running', updatedAt: 900 }),
        runSummary({ id: 'run-waiting', state: 'needs-human', updatedAt: 800 }),
        runSummary({ id: 'run-answered', state: 'needs-human', handled: true, updatedAt: 700 }),
        runSummary({ id: 'run-old-waiting', state: 'needs-human', updatedAt: 100 })
      ])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    // needs-human is terminal and never deleted, so an old blocker must survive any window: a limit
    // here would make the badge, the list and the CLI disagree with the ledger itself.
    const result = (await handlerFor('steward:listRuns')(null, {
      onlyOpen: true,
      limit: 1,
      onlyPending: true
    })) as { runs: { id: string }[] }

    expect(result.runs.map((run) => run.id)).toEqual(['run-waiting', 'run-old-waiting'])
    // The whole ledger is read and filtered here, never in SQL: no limit, no state narrowing.
    expect(ledger.listRuns).toHaveBeenCalledWith({})
  })

  it('answers the whole pending project-event set with onlyPending, ignoring limit', async () => {
    const ledger = makeLedger({
      listProjectEvents: vi.fn(() => [
        projectEvent({ id: 10, kind: 'note', at: 900 }),
        projectEvent({ id: 11, kind: 'launch-failed', handled: true, at: 800 }),
        projectEvent({ id: 12, kind: 'launch-failed', at: 100 })
      ])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listProjectEvents')(null, {
      projectId: 'project-1',
      limit: 1,
      onlyPending: true
    })) as { events: { id: number }[] }

    expect(result.events.map((event) => event.id)).toEqual([12])
    expect(ledger.listProjectEvents).toHaveBeenCalledWith('project-1')
  })

  it('refuses a non-boolean onlyPending on both list channels', async () => {
    const ledger = makeLedger({ listRuns: vi.fn(() => []), listProjectEvents: vi.fn(() => []) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(await handlerFor('steward:listRuns')(null, { onlyPending: 'yes' })).toEqual({
      error: { code: 'steward_invalid_input' }
    })
    expect(
      await handlerFor('steward:listProjectEvents')(null, {
        projectId: 'project-1',
        onlyPending: 1
      })
    ).toEqual({ error: { code: 'steward_invalid_input' } })
    expect(ledger.listRuns).not.toHaveBeenCalled()
    expect(ledger.listProjectEvents).not.toHaveBeenCalled()
  })

  it('keeps the windowed read unchanged when onlyPending is false or absent', async () => {
    const ledger = makeLedger({
      listRuns: vi.fn(() => [
        runSummary({ id: 'run-1', state: 'needs-human' }),
        runSummary({ id: 'run-2', state: 'running' })
      ])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const withoutFlag = (await handlerFor('steward:listRuns')(null, {
      limit: 1
    })) as { runs: { id: string }[] }
    expect(withoutFlag.runs.map((run) => run.id)).toEqual(['run-1'])

    const explicitFalse = (await handlerFor('steward:listRuns')(null, {
      limit: 1,
      onlyPending: false
    })) as { runs: { id: string }[] }
    expect(explicitFalse.runs.map((run) => run.id)).toEqual(['run-1'])
    expect(ledger.listRuns).toHaveBeenCalledWith({ onlyOpen: false, limit: 1 })
  })

  it('returns a run with its 20 most recent events, payload hidden but measured', async () => {
    const ledger = makeLedger({
      getRun: vi.fn(() => runSummary({ state: 'failed' })),
      listEvents: vi.fn(() => [runEvent(), runEvent({ id: 2, kind: 'failed', payload: '{}' })])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:getRun')(null, { runId: 'run-1' })) as {
      run: Record<string, unknown>
      events: Record<string, unknown>[]
    }

    expect(ledger.listEvents).toHaveBeenCalledWith('run-1', 20)
    expect(result.run).not.toHaveProperty('launchCommand')
    expect(result.run).toMatchObject({ endedAt: null, exit: null })
    expect(result.events).toEqual([
      { id: 1, runId: 'run-1', kind: 'started', at: 1_500, payloadBytes: 19 },
      { id: 2, runId: 'run-1', kind: 'failed', at: 1_500, payloadBytes: 2 }
    ])
  })

  it('projects a run exit from its newest pty-exit finished/failed event', async () => {
    const cause = { kind: 'exited', exitCode: 1 }
    const ledger = makeLedger({
      getRun: vi.fn(() => runSummary({ state: 'failed', endedAt: 2_500 })),
      listEvents: vi.fn(() => [
        runEvent({ id: 1, kind: 'started', payload: '{"source":"launch"}' }),
        runEvent({
          id: 2,
          kind: 'failed',
          payload: JSON.stringify({ source: 'pty-exit', ptyId: 'pty-1', code: 1, cause })
        })
      ])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:getRun')(null, { runId: 'run-1' })) as {
      run: Record<string, unknown>
    }

    expect(result.run).toMatchObject({ endedAt: 2_500, exit: { code: 1, cause } })
    // The projection is the only exit data that leaves main; the raw event payload stays hidden.
    expect(JSON.stringify(result.run)).not.toContain('pty-exit')
    expect(JSON.stringify(result.run)).not.toContain('incarnationId')
  })

  it('carries the exit projection into listRuns too, and null when no pty-exit event exists', async () => {
    const cause = { kind: 'signaled', signal: 9 }
    const ledger = makeLedger({
      listRuns: vi.fn(() => [runSummary({ id: 'run-1' }), runSummary({ id: 'run-2' })]),
      listEvents: vi.fn((runId: string) =>
        runId === 'run-1'
          ? [
              runEvent({
                id: 3,
                runId: 'run-1',
                kind: 'finished',
                payload: JSON.stringify({ source: 'pty-exit', ptyId: 'pty-1', code: 137, cause })
              })
            ]
          : [runEvent({ id: 4, runId: 'run-2', kind: 'failed', payload: '{"reason":"nope"}' })]
      )
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listRuns')(null, {})) as {
      runs: { id: string; exit: unknown }[]
    }

    expect(result.runs).toEqual([
      expect.objectContaining({ id: 'run-1', exit: { code: 137, cause } }),
      expect.objectContaining({ id: 'run-2', exit: null })
    ])
  })

  it('includes event payloads and sensitive run fields for getRun when asked', async () => {
    const ledger = makeLedger({
      getRun: vi.fn(() => runSummary()),
      listEvents: vi.fn(() => [runEvent()])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:getRun')(null, {
      runId: 'run-1',
      includeSensitive: true
    })) as { run: Record<string, unknown>; events: Record<string, unknown>[] }

    expect(result.run).toMatchObject({
      launchCommand: 'claude --dangerously-skip-permissions --model sonnet'
    })
    expect(result.events[0]).toMatchObject({ payload: '{"source":"launch"}' })
  })

  it('reports a missing run as a structured error instead of throwing', async () => {
    getLedgerMock.mockReturnValue(makeLedger())
    await loadHandlers()

    expect(await handlerFor('steward:getRun')(null, { runId: 'missing' })).toEqual({
      error: { code: 'steward_run_not_found' }
    })
  })

  it('returns project-event payloads unconditionally: none of the three kinds is sensitive', async () => {
    const launchFailed = projectEvent({
      id: 11,
      kind: 'launch-failed',
      payload: '{"reason":"spawn failed","cause":{"kind":"exited","exitCode":1}}'
    })
    const ledger = makeLedger({ listProjectEvents: vi.fn(() => [projectEvent(), launchFailed]) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    // No flag is passed: the caller gets the payload because the ledger holds no secret here.
    const result = (await handlerFor('steward:listProjectEvents')(null, {
      projectId: 'project-1'
    })) as { events: Record<string, unknown>[] }

    expect(result.events).toEqual([
      {
        id: 10,
        projectId: 'project-1',
        kind: 'note',
        at: 1_200,
        payloadBytes: 33,
        handled: false,
        hasRun: false,
        payload: '{"text":"remember the migration"}'
      },
      {
        id: 11,
        projectId: 'project-1',
        kind: 'launch-failed',
        at: 1_200,
        payloadBytes: 64,
        handled: false,
        hasRun: false,
        payload: '{"reason":"spawn failed","cause":{"kind":"exited","exitCode":1}}'
      }
    ])
  })

  it('tells the view whether a project event names a run', async () => {
    // nit 4: the view drops answers that need a run, so the read has to carry that one bit.
    const ledger = makeLedger({
      listProjectEvents: vi.fn(() => [
        projectEvent({ id: 12, kind: 'router-error', runId: 'run-1' }),
        projectEvent({ id: 13, kind: 'router-error', runId: null })
      ])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listProjectEvents')(null, {
      projectId: 'project-1'
    })) as { events: { hasRun: boolean }[] }

    expect(result.events.map((event) => event.hasRun)).toEqual([true, false])
  })

  it('changes a project permission and pushes exactly one project change', async () => {
    const ledger = makeLedger({ getProject: vi.fn(() => project()) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:setProjectPermission')(null, {
        projectId: 'project-1',
        level: 'full'
      })
    ).toEqual({ ok: true })
    expect(ledger.setProjectPermission).toHaveBeenCalledWith('project-1', 'full')
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledTimes(1)
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledWith('steward:changed', {
      scope: 'project',
      projectId: 'project-1'
    })
  })

  it('reports an unknown project permission target without writing', async () => {
    const ledger = makeLedger({ getProject: vi.fn(() => null) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:setProjectPermission')(null, {
        projectId: 'missing',
        level: 'full'
      })
    ).toEqual({ error: { code: 'steward_project_not_found' } })
    expect(ledger.setProjectPermission).not.toHaveBeenCalled()
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
  })

  it('rejects an unknown permission level instead of writing it', async () => {
    const ledger = makeLedger({ getProject: vi.fn(() => project()) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:setProjectPermission')(null, {
        projectId: 'project-1',
        level: 'root'
      })
    ).toEqual({ error: { code: 'steward_invalid_input' } })
    expect(ledger.setProjectPermission).not.toHaveBeenCalled()
  })

  it('rejects a blank note instead of writing an empty project event', async () => {
    const ledger = makeLedger()
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:addNote')(null, { projectId: 'project-1', text: '   \n\t ' })
    ).toEqual({ error: { code: 'steward_invalid_input' } })
    expect(ledger.addProjectNote).not.toHaveBeenCalled()
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
  })

  it('requires a project for a note and records it with a project change push', async () => {
    const ledger = makeLedger({ getProject: vi.fn(() => project()) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(await handlerFor('steward:addNote')(null, { text: 'hello' })).toEqual({
      error: { code: 'steward_invalid_input' }
    })
    expect(ledger.addProjectNote).not.toHaveBeenCalled()

    expect(
      await handlerFor('steward:addNote')(null, { projectId: 'project-1', text: '  hello  ' })
    ).toEqual({ ok: true })
    // Validated trimmed, stored verbatim: surrounding whitespace is the user's, not noise to drop.
    expect(ledger.addProjectNote).toHaveBeenCalledWith('project-1', '  hello  ')
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledWith('steward:changed', {
      scope: 'project',
      projectId: 'project-1'
    })
  })

  it('refuses a note for a project the ledger does not hold', async () => {
    const ledger = makeLedger({ getProject: vi.fn(() => null) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:addNote')(null, { projectId: 'missing', text: 'hello' })
    ).toEqual({ error: { code: 'steward_project_not_found' } })
    expect(ledger.addProjectNote).not.toHaveBeenCalled()
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
  })

  it('marks a run handled and pushes exactly one run change', async () => {
    const ledger = makeLedger({ getRun: vi.fn(() => runSummary({ state: 'needs-human' })) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:setDecisionHandled')(null, { runId: 'run-1', handled: true })
    ).toEqual({ ok: true })
    expect(ledger.setRunHandled).toHaveBeenCalledWith('run-1', true)
    expect(ledger.setProjectEventHandled).not.toHaveBeenCalled()
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledTimes(1)
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledWith('steward:changed', { scope: 'run' })
  })

  it('takes an acknowledgement back through the same channel', async () => {
    const ledger = makeLedger({ getRun: vi.fn(() => runSummary({ state: 'needs-human' })) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:setDecisionHandled')(null, { runId: 'run-1', handled: false })
    ).toEqual({ ok: true })
    expect(ledger.setRunHandled).toHaveBeenCalledWith('run-1', false)
  })

  it('marks a project event handled and pushes the change for its own project', async () => {
    const ledger = makeLedger({
      getProjectEvent: vi.fn(() => projectEvent({ id: 11, projectId: 'project-2' }))
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:setDecisionHandled')(null, { projectEventId: 11, handled: true })
    ).toEqual({ ok: true })
    expect(ledger.getProjectEvent).toHaveBeenCalledWith(11)
    expect(ledger.setProjectEventHandled).toHaveBeenCalledWith(11, true)
    expect(ledger.setRunHandled).not.toHaveBeenCalled()
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledTimes(1)
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledWith('steward:changed', {
      scope: 'project',
      projectId: 'project-2'
    })
  })

  it('refuses both ids, neither id, and a non-boolean handled flag', async () => {
    const ledger = makeLedger({ getRun: vi.fn(() => runSummary()) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const malformed: unknown[] = [
      { runId: 'run-1', projectEventId: 11, handled: true },
      { handled: true },
      {},
      { runId: 'run-1' },
      { projectEventId: 11, handled: 'yes' },
      { runId: '   ', handled: true },
      { projectEventId: 1.5, handled: true }
    ]

    for (const args of malformed) {
      expect(await handlerFor('steward:setDecisionHandled')(null, args)).toEqual({
        error: { code: 'steward_invalid_input' }
      })
    }
    expect(ledger.setRunHandled).not.toHaveBeenCalled()
    expect(ledger.setProjectEventHandled).not.toHaveBeenCalled()
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
  })

  it('reports an unknown run without writing or pushing', async () => {
    const ledger = makeLedger({ getRun: vi.fn(() => null) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:setDecisionHandled')(null, { runId: 'missing', handled: true })
    ).toEqual({ error: { code: 'steward_run_not_found' } })
    expect(ledger.setRunHandled).not.toHaveBeenCalled()
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
  })

  it('reports an unknown project event separately from an unknown run', async () => {
    const ledger = makeLedger({ getProjectEvent: vi.fn(() => null) })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    expect(
      await handlerFor('steward:setDecisionHandled')(null, { projectEventId: 9999, handled: true })
    ).toEqual({ error: { code: 'steward_event_not_found' } })
    expect(ledger.setProjectEventHandled).not.toHaveBeenCalled()
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
  })

  it('keeps one notifier when registration is repeated', async () => {
    getLedgerMock.mockReturnValue(makeLedger({ getProject: vi.fn(() => project()) }))
    await loadHandlers()

    const { registerStewardHandlers } = await import('./steward')
    registerStewardHandlers()
    registerStewardHandlers()

    await handlerFor('steward:setProjectPermission')(null, {
      projectId: 'project-1',
      level: 'standard'
    })
    // A push for a run-level change carries no projectId.
    const { emitStewardChanged } = await import('../steward/ledger/change-notifier')
    emitStewardChanged('run')

    expect(sendToTrustedUIRendererMock).toHaveBeenCalledTimes(2)
    expect(sendToTrustedUIRendererMock).toHaveBeenLastCalledWith('steward:changed', {
      scope: 'run'
    })
  })

  it('cuts an M3 card payload down to its detail, so the plan never crosses IPC', async () => {
    const ledger = makeLedger({
      listProjectEvents: vi.fn(() => [
        projectEvent({
          id: 12,
          kind: 'decision-pending',
          payload: JSON.stringify({
            detail: 'the goal needs acceptance criteria',
            plan: {
              goal: 'shoot the moon',
              acceptance: { criteria: ['no moon left'], readonly: false },
              agent: 'claude'
            }
          })
        }),
        projectEvent({
          id: 13,
          kind: 'note',
          payload: '{"text":"remember the migration"}'
        })
      ])
    })
    getLedgerMock.mockReturnValue(ledger)
    await loadHandlers()

    const result = (await handlerFor('steward:listProjectEvents')(null, {
      projectId: 'project-1'
    })) as { events: { id: number; payload: string }[] }

    // The card keeps what a person needs to understand why it exists, and nothing that is a prompt.
    expect(result.events[0]?.payload).toBe('{"detail":"the goal needs acceptance criteria"}')
    expect(JSON.stringify(result)).not.toContain('shoot the moon')
    expect(JSON.stringify(result)).not.toContain('no moon left')
    expect(JSON.stringify(result)).not.toContain('"plan"')
    // M2's note keeps its own payload untouched.
    expect(result.events[1]?.payload).toBe('{"text":"remember the migration"}')
  })
})

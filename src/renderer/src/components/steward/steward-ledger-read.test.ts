/**
 * The view's one read, and the pending copies it carries.
 *
 * The window read (`RUNS_LIMIT` / `PROJECT_EVENTS_LIMIT`) is a *display* window: it decides what the
 * ledger pane lists, never what counts as waiting. `needs-human` is terminal and never deleted, so a
 * blocker older than the window must still reach the badge and the decisions list — that is the
 * second, uncapped read these tests pin.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  OUTCOMES_READ_LIMIT,
  type StewardProjectEventView,
  type StewardProjectView,
  type StewardRunView,
  type StewardScheduleView
} from '../../../../shared/steward-view-types'
import {
  mergePendingProjectEvents,
  mergePendingRuns,
  readStewardLedger,
  RUNS_LIMIT
} from './steward-ledger-read'

function makeRun(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'needs-human',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/repo',
    cwd: '/repo',
    updatedAt: 100,
    startedAt: 50,
    endedAt: 90,
    exit: null,
    handled: false,
    attemptOf: null,
    ...overrides
  }
}

function makeEvent(overrides: Partial<StewardProjectEventView> = {}): StewardProjectEventView {
  return {
    id: 1,
    projectId: 'project-1',
    kind: 'launch-failed',
    at: 10,
    payloadBytes: 2,
    payload: '{}',
    handled: false,
    hasRun: false,
    ...overrides
  }
}

function makeProject(overrides: Partial<StewardProjectView> = {}): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::/repo',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1,
    ...overrides
  }
}

function makeSchedule(overrides: Partial<StewardScheduleView> = {}): StewardScheduleView {
  return {
    id: 'schedule-1',
    projectId: 'project-1',
    rrule: 'FREQ=DAILY;BYHOUR=9',
    text: '把昨天的 CI 失败整理成一份清单',
    parserVersion: 1,
    enabled: true,
    nextAt: 1_000,
    materializedUntil: 2_000,
    semanticsPinned: null,
    createdAt: 1,
    ...overrides
  }
}

function stubApi(overrides: {
  projects?: StewardProjectView[]
  runs?: unknown
  pendingRuns?: unknown
  events?: unknown
  pendingEvents?: unknown
  tasks?: unknown
  outcomes?: unknown
  schedules?: unknown
}): {
  listRuns: ReturnType<typeof vi.fn>
  listProjectEvents: ReturnType<typeof vi.fn>
  listTasks: ReturnType<typeof vi.fn>
  listOutcomes: ReturnType<typeof vi.fn>
  listSchedules: ReturnType<typeof vi.fn>
} {
  const listRuns = vi.fn(async (args: { onlyPending?: boolean } = {}) =>
    args.onlyPending === true
      ? (overrides.pendingRuns ?? { runs: [], unpricedEndedRuns: 0 })
      : (overrides.runs ?? { runs: [], unpricedEndedRuns: 0 })
  )
  const listProjectEvents = vi.fn(
    async (args: { projectId: string; limit?: number; onlyPending?: boolean }) =>
      args.onlyPending === true
        ? (overrides.pendingEvents ?? { events: [] })
        : (overrides.events ?? { events: [] })
  )
  const listTasks = vi.fn(async () => overrides.tasks ?? { tasks: [] })
  const listOutcomes = vi.fn(async () => overrides.outcomes ?? { outcomes: [] })
  const listSchedules = vi.fn(async () => overrides.schedules ?? { schedules: [] })
  const api = {
    steward: {
      listProjects: vi.fn(async () => ({ projects: overrides.projects ?? [] })),
      listProjectEvents,
      listRuns,
      listTasks,
      listOutcomes,
      listSchedules
    }
  }
  vi.stubGlobal('window', { api })
  return { listRuns, listProjectEvents, listTasks, listOutcomes, listSchedules }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readStewardLedger', () => {
  it('reads the display window and the uncapped pending set in one pass', async () => {
    const { listRuns, listProjectEvents } = stubApi({
      projects: [makeProject()],
      runs: { runs: [makeRun({ id: 'run-window' })] },
      pendingRuns: { runs: [makeRun({ id: 'run-window' }), makeRun({ id: 'run-old' })] },
      events: { events: [makeEvent({ id: 1, kind: 'note' })] },
      pendingEvents: { events: [makeEvent({ id: 2 })] }
    })

    const result = await readStewardLedger()

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.data.runs.map((run) => run.id)).toEqual(['run-window'])
    expect(result.data.pendingRuns.map((run) => run.id)).toEqual(['run-window', 'run-old'])
    expect(result.data.projectEvents['project-1']?.map((event) => event.id)).toEqual([1])
    expect(result.data.pendingProjectEvents['project-1']?.map((event) => event.id)).toEqual([2])
    expect(listRuns).toHaveBeenCalledWith({ limit: RUNS_LIMIT })
    expect(listRuns).toHaveBeenCalledWith({ onlyPending: true })
    expect(listProjectEvents).toHaveBeenCalledWith({ projectId: 'project-1', limit: 20 })
    expect(listProjectEvents).toHaveBeenCalledWith({ projectId: 'project-1', onlyPending: true })
  })

  it('carries the timers in the same pass, and a failed read never blanks the ledger', async () => {
    // §5.4: the timers ride the one refresh. Mutation: drop the schedules read from the batch → the
    // pane renders “no timers” for a project that has one, which is a claim about the ledger.
    const first = stubApi({ schedules: { schedules: [makeSchedule()] } })
    const result = await readStewardLedger()
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data.schedules.map((schedule) => schedule.id)).toEqual(['schedule-1'])
      expect(result.data.schedulesFailed).toBe(false)
    }
    expect(first.listSchedules).toHaveBeenCalledTimes(1)

    // Mutation: make a refused timer read fail the whole ledger → one unreadable projection hides
    // every session and project the person could still act on.
    stubApi({ schedules: { error: { code: 'steward_ledger_unreadable' } } })
    const second = await readStewardLedger()
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(second.data.schedules).toEqual([])
      expect(second.data.schedulesFailed).toBe(true)
    }
  })

  it('names a failed pending read instead of quietly counting a shorter queue', async () => {
    stubApi({ pendingRuns: { error: { code: 'steward_ledger_unreadable' } } })

    expect(await readStewardLedger()).toEqual({
      ok: false,
      code: 'steward_ledger_unreadable'
    })
  })

  it('names a failed pending project-event read too', async () => {
    stubApi({
      projects: [makeProject()],
      runs: { runs: [] },
      pendingRuns: { runs: [] },
      events: { events: [] },
      pendingEvents: { error: { code: 'steward_ledger_unavailable' } }
    })

    expect(await readStewardLedger()).toEqual({
      ok: false,
      code: 'steward_ledger_unavailable'
    })
  })

  it('reports a rejected IPC call as read-failed', async () => {
    vi.stubGlobal('window', {
      api: {
        steward: {
          listProjects: vi.fn(async () => {
            throw new Error('ipc unavailable')
          })
        }
      }
    })

    expect(await readStewardLedger()).toEqual({ ok: false, code: 'steward_read_failed' })
  })

  it('reads tasks and the window runs’ outcomes in the same pass (R11B-9)', async () => {
    const { listTasks, listOutcomes } = stubApi({
      projects: [makeProject()],
      runs: { runs: [makeRun({ id: 'run-1' }), makeRun({ id: 'run-2' })] },
      tasks: {
        tasks: [
          {
            id: 'task-1',
            projectId: 'project-1',
            state: 'running',
            createdAt: 1,
            attemptCount: 1,
            summary: '…'
          }
        ]
      },
      outcomes: {
        outcomes: [{ runId: 'run-1', outcome: 'accepted', decidedBy: 'human', at: 1 }]
      }
    })

    const result = await readStewardLedger()

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.data.tasks.map((task) => task.id)).toEqual(['task-1'])
    expect(result.data.tasksFailed).toBe(false)
    expect(result.data.outcomes['run-1']?.outcome).toBe('accepted')
    expect(result.data.outcomesFailed).toBe(false)
    expect(listTasks).toHaveBeenCalledTimes(1)
    // Only the window's runs are asked about, once each.
    expect(listOutcomes).toHaveBeenCalledWith({ runIds: ['run-1', 'run-2'] })
  })

  it('reads outcomes in batches even when the window is larger than one outcome read', async () => {
    const runs = Array.from({ length: 450 }, (_, index) =>
      makeRun({ id: `run-${String(index)}`, updatedAt: index })
    )
    const { listOutcomes } = stubApi({
      projects: [makeProject()],
      runs: { runs },
      outcomes: {
        outcomes: [{ runId: 'run-449', outcome: 'accepted', decidedBy: 'human', at: 1 }]
      }
    })

    const result = await readStewardLedger()

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    // OUTCOMES_READ_LIMIT is 200, and the window (450 here) is not held to it: three batches.
    expect(OUTCOMES_READ_LIMIT).toBe(200)
    expect(listOutcomes).toHaveBeenCalledTimes(3)
    const asked = listOutcomes.mock.calls.map(
      ([args]) => (args as { runIds: string[] }).runIds.length
    )
    expect(asked).toEqual([200, 200, 50])
    expect(result.data.outcomes['run-449']?.outcome).toBe('accepted')
    expect(result.data.outcomesFailed).toBe(false)
  })

  it('fails the whole outcome read when one batch is refused, never a partial map', async () => {
    const runs = Array.from({ length: 450 }, (_, index) => makeRun({ id: `run-${String(index)}` }))
    const { listOutcomes } = stubApi({
      projects: [makeProject()],
      runs: { runs },
      outcomes: { outcomes: [{ runId: 'run-0', outcome: 'accepted', decidedBy: 'human', at: 1 }] }
    })
    listOutcomes
      .mockResolvedValueOnce({
        outcomes: [{ runId: 'run-0', outcome: 'accepted', decidedBy: 'human', at: 1 }]
      })
      .mockResolvedValueOnce({ error: { code: 'steward_ledger_unreadable' } })

    const result = await readStewardLedger()

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.data.outcomes).toEqual({})
    expect(result.data.outcomesFailed).toBe(true)
  })

  it('keeps the sessions readable when either new read fails (R11B-9)', async () => {
    stubApi({
      projects: [makeProject()],
      runs: { runs: [makeRun({ id: 'run-1' })] },
      tasks: { error: { code: 'steward_ledger_unreadable' } },
      outcomes: { error: { code: 'steward_ledger_unreadable' } }
    })

    const result = await readStewardLedger()

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    expect(result.data.runs.map((run) => run.id)).toEqual(['run-1'])
    expect(result.data.tasks).toEqual([])
    expect(result.data.tasksFailed).toBe(true)
    expect(result.data.outcomes).toEqual({})
    expect(result.data.outcomesFailed).toBe(true)
  })
})

describe('mergePendingRuns', () => {
  it('keeps the window order, lets the pending copy win and appends what the window lost', () => {
    const windowRun = makeRun({ id: 'run-window', updatedAt: 100, handled: false })
    const pendingWindowRun = makeRun({ id: 'run-window', updatedAt: 100, handled: true })
    const oldRun = makeRun({ id: 'run-old', updatedAt: 10 })

    const merged = mergePendingRuns([windowRun], [pendingWindowRun, oldRun])

    expect(merged.map((run) => [run.id, run.handled])).toEqual([
      ['run-window', true],
      ['run-old', false]
    ])
  })

  it('drops a duplicate id instead of listing the same decision twice', () => {
    const run = makeRun({ id: 'run-1' })

    expect(mergePendingRuns([run], [run, makeRun({ id: 'run-1', handled: true })])).toHaveLength(1)
  })
})

describe('mergePendingProjectEvents', () => {
  it('merges per project, pending copies first and outside-window events kept', () => {
    const windowEvent = makeEvent({ id: 7, kind: 'note' })
    const pendingWindowEvent = makeEvent({ id: 7, kind: 'launch-failed' })
    const oldEvent = makeEvent({ id: 3, at: 5 })

    const merged = mergePendingProjectEvents(
      { 'project-1': [windowEvent] },
      { 'project-1': [pendingWindowEvent, oldEvent], 'project-2': [makeEvent({ id: 9 })] }
    )

    expect(Object.keys(merged)).toEqual(['project-1', 'project-2'])
    expect(merged['project-1']?.map((event) => [event.id, event.kind])).toEqual([
      [7, 'launch-failed'],
      [3, 'launch-failed']
    ])
    expect(merged['project-2']?.map((event) => event.id)).toEqual([9])
  })

  it('keeps a window project with nothing pending as it was', () => {
    const merged = mergePendingProjectEvents({ 'project-1': [makeEvent({ id: 1 })] }, {})

    expect(merged['project-1']?.map((event) => event.id)).toEqual([1])
  })

  it('carries the ledgers unpriced-ended count with the window (M4 §9)', async () => {
    stubApi({ runs: { runs: [makeRun()], unpricedEndedRuns: 1 } })

    const result = await readStewardLedger()

    // Mutation: drop the field from the data → the briefing can never name an unpriced run.
    expect(result.ok && result.data.unpricedEndedRuns).toBe(1)
  })

  it('carries the recorded budget basis, and keeps "nothing recorded" distinguishable (M4 §9)', async () => {
    stubApi({ runs: { runs: [], unpricedEndedRuns: 0, budgetBasis: 'run-count' } })
    const recorded = await readStewardLedger()
    // Mutation: default a missing basis to 'session' → a viewer claims dollar pricing nobody did.
    expect(recorded.ok && recorded.data.budgetBasis).toBe('run-count')

    stubApi({ runs: { runs: [], unpricedEndedRuns: 0, budgetBasis: null } })
    const unrecorded = await readStewardLedger()
    expect(unrecorded.ok && unrecorded.data.budgetBasis).toBeNull()
  })
})

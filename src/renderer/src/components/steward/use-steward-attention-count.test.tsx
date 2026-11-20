// @vitest-environment happy-dom

/**
 * The badge's live source. The sidebar is mounted for the whole session while the steward view is
 * closed most of the time, so this hook must (a) count with the decisions pane's own predicate,
 * (b) re-read on every `steward:changed` push, and (c) announce, exactly once, a decision that
 * crossed from the ledger into the person's queue — and announce nothing for any other change.
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  StewardChangedPayload,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import { useStewardAttentionCount } from './use-steward-attention-count'
import { countPending } from './steward-view-types'

function makeRun(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'running',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/work/orca',
    cwd: '/work/orca',
    updatedAt: 100,
    startedAt: 50,
    endedAt: null,
    exit: null,
    handled: false,
    attemptOf: null,
    ...overrides
  }
}

function createHarness() {
  let changeListener: ((payload: StewardChangedPayload) => void) | null = null
  const state = {
    projects: [] as StewardProjectView[],
    runs: [] as StewardRunView[],
    events: [] as StewardProjectEventView[]
  }
  const api = {
    steward: {
      listProjects: vi.fn(async () => ({ projects: state.projects })),
      listProjectEvents: vi.fn(async () => ({ events: state.events })),
      listRuns: vi.fn(async () => ({ runs: state.runs })),
      listTasks: vi.fn(async () => ({ tasks: [] })),
      listOutcomes: vi.fn(async () => ({ outcomes: [] })),
      listSchedules: vi.fn(async () => ({ schedules: [] })),
      listOutcomeRows: vi.fn(async () => ({ rows: [] })),
      onChanged: vi.fn((callback: (payload: StewardChangedPayload) => void) => {
        changeListener = callback
        return () => {
          changeListener = null
        }
      })
    },
    notifications: {
      dispatch: vi.fn().mockResolvedValue({ delivered: true })
    }
  }
  return {
    api,
    state,
    pushChange(payload: StewardChangedPayload = { scope: 'run' }): void {
      act(() => {
        changeListener?.(payload)
      })
    },
    hasListener: (): boolean => changeListener !== null
  }
}

type Harness = ReturnType<typeof createHarness>

let harness: Harness

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  harness = createHarness()
  window.api = harness.api as unknown as Window['api']
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** Waits for the first settled read: `null` means the count is not known yet. */
async function renderCount() {
  const rendered = renderHook(() => useStewardAttentionCount())
  await waitFor(() => {
    expect(rendered.result.current).not.toBeNull()
  })
  return rendered
}

async function expectCount(result: { current: number | null }, count: number): Promise<void> {
  await waitFor(() => {
    expect(result.current).toBe(count)
  })
}

// The sidebar hook debounces like the view (300ms after the last push) to match ledger write bursts.
function pushAndSettle(payload?: StewardChangedPayload): void {
  vi.useFakeTimers()
  harness.pushChange(payload)
  act(() => {
    vi.advanceTimersByTime(300)
  })
  vi.useRealTimers()
}

describe('useStewardAttentionCount', () => {
  it('counts what the decisions pane counts, not the sessions that merely exist', async () => {
    harness.state.projects = [
      {
        id: 'project-1',
        worktreeId: 'repo::/work/orca',
        kind: 'git',
        permissionLevel: 'standard',
        createdAt: 1
      }
    ]
    harness.state.runs = [
      makeRun({ id: 'run-1' }),
      makeRun({ id: 'run-2', state: 'finished' }),
      makeRun({ id: 'run-3', state: 'needs-human' }),
      makeRun({ id: 'run-4', state: 'needs-human', handled: true })
    ]
    harness.state.events = [
      {
        id: 1,
        projectId: 'project-1',
        kind: 'launch-failed',
        at: 10,
        payloadBytes: 2,
        payload: '{}',
        handled: false,
        hasRun: false
      },
      {
        id: 2,
        projectId: 'project-1',
        kind: 'launch-failed',
        at: 11,
        payloadBytes: 2,
        payload: '{}',
        handled: true,
        hasRun: false
      }
    ]

    const { result } = await renderCount()

    await expectCount(result, 2)
    // R15: the badge is literally `countPending` over the same rows, not a second rule.
    expect(result.current).toBe(
      countPending(harness.state.runs, { 'project-1': harness.state.events })
    )
    expect(harness.api.notifications.dispatch).not.toHaveBeenCalled()
  })

  it('re-reads and recounts on a ledger push', async () => {
    const { result } = await renderCount()
    await expectCount(result, 0)

    harness.state.runs = [makeRun({ state: 'needs-human' })]
    pushAndSettle()
    await expectCount(result, 1)

    harness.state.runs = [makeRun({ state: 'needs-human', handled: true })]
    pushAndSettle()
    await expectCount(result, 0)
  })

  it('stays silent when a session only changes state', async () => {
    harness.state.runs = [makeRun({ state: 'running' })]
    await renderCount()

    harness.state.runs = [makeRun({ state: 'running', updatedAt: 200 })]
    pushAndSettle()
    harness.state.runs = [
      makeRun({
        state: 'finished',
        endedAt: 300,
        exit: { code: 0, cause: { kind: 'exited', exitCode: 0 } }
      })
    ]
    pushAndSettle()
    await waitFor(() => {
      // One read per push (`listProjects` once per read; each read asks for two run lists).
      expect(harness.api.steward.listProjects).toHaveBeenCalledTimes(3)
    })

    expect(harness.api.notifications.dispatch).not.toHaveBeenCalled()
  })

  it('announces a decision that appears, once, with a stable identity', async () => {
    const { result } = await renderCount()
    await expectCount(result, 0)

    harness.state.runs = [makeRun({ state: 'needs-human' })]
    pushAndSettle()
    await waitFor(() => {
      expect(harness.api.notifications.dispatch).toHaveBeenCalledTimes(1)
    })

    expect(harness.api.notifications.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'steward-decision',
        notificationId: 'steward-decision:run:run-1',
        attentionKey: 'steward-decision:run:run-1'
      })
    )
    const [request] = harness.api.notifications.dispatch.mock.calls[0] as [
      { stewardNotice: { title: string; body: string } }
    ]
    expect(request.stewardNotice.body).toContain('orca')

    // The same decision seen again through another push is not news.
    pushAndSettle()
    await waitFor(() => {
      expect(harness.api.steward.listProjects).toHaveBeenCalledTimes(3)
    })
    expect(harness.api.notifications.dispatch).toHaveBeenCalledTimes(1)
  })

  it('re-announces a decision whose notification was rejected instead of dropping it', async () => {
    const { result } = await renderCount()
    await expectCount(result, 0)
    harness.api.notifications.dispatch.mockRejectedValueOnce(new Error('notification host down'))

    harness.state.runs = [makeRun({ state: 'needs-human' })]
    pushAndSettle()
    await waitFor(() => {
      expect(harness.api.notifications.dispatch).toHaveBeenCalledTimes(1)
    })

    // A failed banner must not become a silently lost blocker: the key is unmarked, so the next read
    // treats it as fresh and tries again.
    pushAndSettle()
    await waitFor(() => {
      expect(harness.api.notifications.dispatch).toHaveBeenCalledTimes(2)
    })
    expect(harness.api.notifications.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ notificationId: 'steward-decision:run:run-1' })
    )

    // The retry succeeded, so it is news no longer: a further push stays quiet.
    pushAndSettle()
    await waitFor(() => {
      expect(harness.api.steward.listProjects).toHaveBeenCalledTimes(4)
    })
    expect(harness.api.notifications.dispatch).toHaveBeenCalledTimes(2)
  })

  it('announces each newly waiting decision and stays quiet for one already announced', async () => {
    harness.state.runs = [makeRun({ id: 'run-1', state: 'needs-human' })]
    await renderCount()

    harness.state.runs = [
      makeRun({ id: 'run-1', state: 'needs-human' }),
      makeRun({ id: 'run-2', state: 'needs-human' })
    ]
    pushAndSettle()
    await waitFor(() => {
      expect(harness.api.notifications.dispatch).toHaveBeenCalledTimes(1)
    })
    expect(harness.api.notifications.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ notificationId: 'steward-decision:run:run-2' })
    )
  })

  it('announces a launch that failed before it became a session', async () => {
    harness.state.projects = [
      {
        id: 'project-1',
        worktreeId: 'repo::/work/orca',
        kind: 'git',
        permissionLevel: 'standard',
        createdAt: 1
      }
    ]
    await renderCount()

    harness.state.events = [
      {
        id: 9,
        projectId: 'project-1',
        kind: 'launch-failed',
        at: 10,
        payloadBytes: 2,
        payload: JSON.stringify({ cause: { kind: 'exited', exitCode: 1 } }),
        handled: false,
        hasRun: false
      }
    ]
    pushAndSettle({ scope: 'project', projectId: 'project-1' })
    await waitFor(() => {
      expect(harness.api.notifications.dispatch).toHaveBeenCalledTimes(1)
    })
    expect(harness.api.notifications.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ notificationId: 'steward-decision:event:9' })
    )
  })

  it('does not notify when answering the decision is what changed', async () => {
    harness.state.runs = [makeRun({ state: 'needs-human' })]
    const { result } = await renderCount()
    await expectCount(result, 1)
    expect(harness.api.notifications.dispatch).not.toHaveBeenCalled()

    harness.state.runs = [makeRun({ state: 'needs-human', handled: true })]
    pushAndSettle()
    await waitFor(() => {
      expect(harness.api.steward.listProjects).toHaveBeenCalledTimes(2)
    })
    await expectCount(result, 0)
    expect(harness.api.notifications.dispatch).not.toHaveBeenCalled()
  })

  it('discards a slow read that lands after a newer one', async () => {
    const { result } = await renderCount()
    await expectCount(result, 0)

    // From here on the hook's reads are answered by hand, in the order the test chooses.
    const pendingReads: ((value: { projects: never[] }) => void)[] = []
    harness.api.steward.listProjects.mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingReads.push(resolve as (value: { projects: never[] }) => void)
        })
    )

    vi.useFakeTimers()
    harness.pushChange()
    act(() => {
      vi.advanceTimersByTime(300)
    })
    vi.useRealTimers()
    await waitFor(() => {
      expect(pendingReads).toHaveLength(1)
    })

    vi.useFakeTimers()
    harness.pushChange()
    act(() => {
      vi.advanceTimersByTime(300)
    })
    vi.useRealTimers()
    await waitFor(() => {
      expect(pendingReads).toHaveLength(2)
    })

    // The newer read answers first with two decisions, then the older one answers with five.
    harness.state.runs = [
      makeRun({ id: 'run-1', state: 'needs-human' }),
      makeRun({ id: 'run-2', state: 'needs-human' })
    ]
    await act(async () => {
      pendingReads[1]?.({ projects: [] })
    })
    await expectCount(result, 2)

    harness.state.runs = Array.from({ length: 5 }, (_, index) =>
      makeRun({ id: `run-old-${index}`, state: 'needs-human' })
    )
    await act(async () => {
      pendingReads[0]?.({ projects: [] })
    })
    await expectCount(result, 2)
  })

  it('stays quiet when the ledger cannot be read', async () => {
    const { result } = await renderCount()
    await expectCount(result, 0)

    harness.api.steward.listRuns.mockResolvedValue({
      error: { code: 'steward_ledger_unavailable' }
    } as never)
    harness.api.steward.listProjects.mockResolvedValue({
      error: { code: 'steward_ledger_unavailable' }
    } as never)
    pushAndSettle()

    // The failed read keeps the last known number and, above all, announces nothing.
    await waitFor(() => {
      expect(harness.api.steward.listProjects).toHaveBeenCalledTimes(2)
    })
    await expectCount(result, 0)
    expect(harness.api.notifications.dispatch).not.toHaveBeenCalled()
  })

  it('stops listening when the sidebar unmounts', async () => {
    const { unmount } = await renderCount()
    expect(harness.hasListener()).toBe(true)
    unmount()
    expect(harness.hasListener()).toBe(false)
  })
})

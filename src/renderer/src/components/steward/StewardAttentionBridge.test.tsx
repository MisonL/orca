// @vitest-environment happy-dom

/**
 * The resident attention bridge (§6.5).
 *
 * The count used to live inside `StewardSidebarButton`, and the sidebar only mounts its navigation
 * while it is open — so a collapsed sidebar meant no listener at all, and the docstring's "always on"
 * was not true. This bridge is mounted by `AppBackgroundServices`, which no surface unmounts, and
 * publishes the count into the store the badge reads.
 */

import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StewardChangedPayload, StewardRunView } from '../../../../shared/steward-view-types'

const storeMock = vi.hoisted(() => ({
  state: { setStewardAttentionCount: vi.fn() }
}))

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: typeof storeMock.state) => unknown) => selector(storeMock.state)
}))

import { StewardAttentionBridge } from './StewardAttentionBridge'

function makeRun(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'needs-human',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/work/orca',
    cwd: '/work/orca',
    updatedAt: 100,
    startedAt: 50,
    endedAt: 90,
    exit: null,
    handled: false,
    attemptOf: null,
    ...overrides
  }
}

function createHarness() {
  const state = { runs: [] as StewardRunView[] }
  const api = {
    steward: {
      listProjects: vi.fn(async () => ({ projects: [] })),
      listProjectEvents: vi.fn(async () => ({ events: [] })),
      listRuns: vi.fn(async () => ({ runs: state.runs })),
      listTasks: vi.fn(async () => ({ tasks: [] })),
      listOutcomes: vi.fn(async () => ({ outcomes: [] })),
      listSchedules: vi.fn(async () => ({ schedules: [] })),
      listOutcomeRows: vi.fn(async () => ({ rows: [] })),
      onChanged: vi.fn((_callback: (payload: StewardChangedPayload) => void) => () => {})
    },
    notifications: { dispatch: vi.fn(async () => ({ delivered: true })) }
  }
  return { api, state }
}

let harness: ReturnType<typeof createHarness>

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  harness = createHarness()
  window.api = harness.api as unknown as Window['api']
  storeMock.state.setStewardAttentionCount.mockClear()
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('StewardAttentionBridge', () => {
  it('renders nothing: it is a service, not a surface', () => {
    const { container } = render(<StewardAttentionBridge />)

    expect(container.childNodes).toHaveLength(0)
  })

  it('publishes "not read yet" first, then the count the hook settled on', async () => {
    harness.state.runs = [makeRun(), makeRun({ id: 'run-2' })]
    render(<StewardAttentionBridge />)

    // §6.5: before the first read the badge must stay hidden, so the bridge publishes the unknown
    // state rather than a zero it cannot prove.
    expect(storeMock.state.setStewardAttentionCount).toHaveBeenCalledWith(null)
    await waitFor(() => {
      expect(storeMock.state.setStewardAttentionCount).toHaveBeenCalledWith(2)
    })
  })

  it('publishes zero once a read settles and nothing waits', async () => {
    render(<StewardAttentionBridge />)

    await waitFor(() => {
      expect(storeMock.state.setStewardAttentionCount).toHaveBeenLastCalledWith(0)
    })
  })

  it('keeps listening after the render, so a change with no view open still lands in the store', async () => {
    let changeListener: ((payload: StewardChangedPayload) => void) | null = null
    harness.api.steward.onChanged.mockImplementation(
      (callback: (payload: StewardChangedPayload) => void) => {
        changeListener = callback
        return () => {
          changeListener = null
        }
      }
    )
    render(<StewardAttentionBridge />)
    await waitFor(() => {
      expect(storeMock.state.setStewardAttentionCount).toHaveBeenLastCalledWith(0)
    })

    harness.state.runs = [makeRun()]
    vi.useFakeTimers()
    act(() => {
      changeListener?.({ scope: 'run' })
    })
    act(() => {
      vi.advanceTimersByTime(300)
    })
    vi.useRealTimers()

    await waitFor(() => {
      expect(storeMock.state.setStewardAttentionCount).toHaveBeenLastCalledWith(1)
    })
  })
})

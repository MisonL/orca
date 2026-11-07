// @vitest-environment happy-dom

/**
 * The shell's contract: three states, the entry-tab rule (§7.1) and the trailing-edge refresh.
 * Pane contents are Tasks 6-8; here the panes are placeholders, so these tests assert the shell.
 *
 * Note on the empty state: §7.4 gives the 接班会 tab no empty state ("health is silence"), so the
 * empty-state case is asserted on 项目台账 — the tab whose empty state the spec defines.
 */

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  StewardChangedPayload,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import StewardPage from './StewardPage'

function makeRun(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'running',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::main',
    cwd: '/repo',
    updatedAt: 1,
    startedAt: 1,
    endedAt: null,
    exit: null,
    handled: false,
    ...overrides
  }
}

function makeProject(overrides: Partial<StewardProjectView> = {}): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::main',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1,
    ...overrides
  }
}

function makeProjectEvent(
  overrides: Partial<StewardProjectEventView> = {}
): StewardProjectEventView {
  return {
    id: 1,
    projectId: 'project-1',
    kind: 'launch-failed',
    at: 1,
    payloadBytes: 2,
    payload: '{}',
    handled: false,
    ...overrides
  }
}

function createHarness() {
  let changeListener: ((payload: StewardChangedPayload) => void) | null = null
  const api = {
    steward: {
      listProjects: vi.fn().mockResolvedValue({ projects: [] }),
      listProjectEvents: vi.fn().mockResolvedValue({ events: [] }),
      listRuns: vi.fn().mockResolvedValue({ runs: [] }),
      getRun: vi.fn(),
      setProjectPermission: vi.fn(),
      addNote: vi.fn(),
      onChanged: vi.fn((callback: (payload: StewardChangedPayload) => void) => {
        changeListener = callback
        return () => {
          changeListener = null
        }
      })
    },
    ui: {
      get: vi.fn().mockResolvedValue({ stewardActiveTab: undefined }),
      set: vi.fn().mockResolvedValue(undefined)
    }
  }
  return {
    api,
    pushChange(payload: StewardChangedPayload): void {
      act(() => {
        changeListener?.(payload)
      })
    },
    hasChangeListener: (): boolean => changeListener !== null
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
  cleanup()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function renderPage() {
  const result = render(<StewardPage />)
  await act(async () => {})
  return result
}

function selectedTabName(getByRole: (role: string, options: { name: string }) => HTMLElement) {
  const tabs = ['Briefing', 'Project ledger', 'Needs your call'] as const
  return tabs.find((name) => getByRole('tab', { name }).getAttribute('aria-selected') === 'true')
}

describe('StewardPage states', () => {
  it('shows the skeleton while the first load is still in flight', async () => {
    harness.api.steward.listProjects.mockReturnValue(new Promise(() => {}))
    const { container } = await renderPage()

    const status = container.querySelector('[role="status"]')
    expect(status).not.toBeNull()
    expect(status?.getAttribute('aria-busy')).toBe('true')
    expect(container.textContent).not.toContain('No projects yet')
  })

  it('renders the ledger empty state on the ledger tab, never on the briefing tab', async () => {
    const { container, getByRole } = await renderPage()

    // Nothing needs a call and no tab was persisted, so the shell opens on 接班会 — which has no
    // empty state by design (§7.4).
    expect(selectedTabName(getByRole)).toBe('Briefing')
    expect(container.textContent).not.toContain('No projects yet')

    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await waitFor(() => {
      expect(container.textContent).toContain('No projects yet')
    })
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('renders a failed read as an alert banner, never as an empty ledger', async () => {
    harness.api.steward.listProjects.mockResolvedValue({
      error: { code: 'steward_ledger_unavailable' }
    })
    const { container, getByRole } = await renderPage()

    const alert = await waitFor(() => getByRole('alert'))
    expect(alert.textContent).toContain('steward_ledger_unavailable')
    expect(alert.textContent).toContain('The steward ledger is not open on this machine yet.')
    expect(alert.textContent).toContain('orca steward ledger list --json')
    expect(container.textContent).not.toContain('No projects yet')

    // Switching to the ledger must not turn the failure into the empty state.
    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await act(async () => {})
    expect(container.textContent).not.toContain('No projects yet')
  })

  it('names an unreadable ledger separately from one that is not open', async () => {
    harness.api.steward.listProjects.mockResolvedValue({
      error: { code: 'steward_ledger_unreadable' }
    })
    const { getByRole } = await renderPage()

    const alert = await waitFor(() => getByRole('alert'))
    expect(alert.textContent).toContain('The steward ledger could not be read.')
    expect(alert.textContent).not.toContain('The steward ledger is not open on this machine yet.')
  })

  it('keeps the last good rows when a refresh fails, without going back to the skeleton', async () => {
    harness.api.steward.listProjects.mockResolvedValueOnce({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockResolvedValueOnce({ runs: [makeRun({ state: 'running' })] })
    const { container, getByRole } = await renderPage()
    await waitFor(() => {
      expect(container.querySelector('[role="status"]')).toBeNull()
    })

    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await act(async () => {})
    expect(getByRole('list', { name: 'Projects under the steward' })).toBeTruthy()

    harness.api.steward.listProjects.mockResolvedValue({
      error: { code: 'steward_ledger_unreadable' }
    })
    vi.useFakeTimers()
    harness.pushChange({ scope: 'all' })
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    vi.useRealTimers()

    const alert = await waitFor(() => getByRole('alert'))
    expect(alert.textContent).toContain('steward_ledger_unreadable')
    // The stale project keeps the ledger pane out of its empty state, and the skeleton never returns.
    expect(getByRole('list', { name: 'Projects under the steward' })).toBeTruthy()
    expect(container.textContent).not.toContain('No projects yet')
    expect(container.querySelector('[role="status"]')).toBeNull()
  })
})

describe('StewardPage entry tab', () => {
  it('opens on the decisions tab when a run needs a person', async () => {
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [makeRun({ id: 'run-1', state: 'needs-human' })]
    })
    const { getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
  })

  it('opens on the decisions tab when a project reports a failed launch', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listProjectEvents.mockResolvedValue({
      events: [makeProjectEvent({ kind: 'launch-failed' })]
    })
    const { getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
    expect(harness.api.steward.listProjectEvents).toHaveBeenCalledWith({
      projectId: 'project-1',
      limit: 20
    })
  })

  it('restores the persisted tab when nothing needs a call', async () => {
    harness.api.ui.get.mockResolvedValue({ stewardActiveTab: 'ledger' })
    const { getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Project ledger' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
  })

  it('lets the pending rule win over the persisted tab', async () => {
    harness.api.ui.get.mockResolvedValue({ stewardActiveTab: 'ledger' })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [makeRun({ id: 'run-1', state: 'needs-human' })]
    })
    const { getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
  })

  it('does not persist the tab it derived on entry', async () => {
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [makeRun({ id: 'run-1', state: 'needs-human' })]
    })
    const { getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
    // The entry rule is derived, not a preference: writing it would overwrite the stored tab.
    expect(harness.api.ui.set).not.toHaveBeenCalled()
  })

  it('persists the tab the user picks', async () => {
    const { getByRole } = await renderPage()

    fireEvent.click(getByRole('tab', { name: 'Needs your call' }))
    await act(async () => {})

    expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe('true')
    expect(harness.api.ui.set).toHaveBeenCalledWith({ stewardActiveTab: 'decisions' })
  })
})

describe('StewardPage refresh', () => {
  it('refreshes once, 300ms after the last change push', async () => {
    await renderPage()
    const loadsAfterMount = harness.api.steward.listProjects.mock.calls.length
    vi.useFakeTimers()

    harness.pushChange({ scope: 'all' })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    harness.pushChange({ scope: 'all' })
    act(() => {
      vi.advanceTimersByTime(299)
    })
    expect(harness.api.steward.listProjects).toHaveBeenCalledTimes(loadsAfterMount)

    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(harness.api.steward.listProjects).toHaveBeenCalledTimes(loadsAfterMount + 1)
  })

  it('unsubscribes from ledger changes when the view unmounts', async () => {
    const { unmount } = await renderPage()
    expect(harness.hasChangeListener()).toBe(true)

    unmount()
    expect(harness.hasChangeListener()).toBe(false)
  })
})

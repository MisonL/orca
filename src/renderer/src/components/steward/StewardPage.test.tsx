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

// The page consumes the "a notification asked for the decisions list" flag (§6.5) and clears it, so
// the sidebar/bridge side can set it without knowing whether the page is mounted.
const storeMock = vi.hoisted(() => {
  const clearPendingStewardDecisionFocus = vi.fn()
  const updateSettings = vi.fn(async () => {})
  const settings: {
    stewardBudget?: Record<string, unknown>
    stewardGithub?: Record<string, unknown>
    stewardIm?: Record<string, unknown>
  } = {}
  return {
    state: {
      pendingStewardDecisionFocus: false,
      clearPendingStewardDecisionFocus,
      settings,
      updateSettings,
      // §6.4: the page offers a remote source only for paired environments; the shell tests run local.
      runtimeEnvironments: [] as { id: string; name: string }[]
    },
    clearPendingStewardDecisionFocus,
    updateSettings
  }
})

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: typeof storeMock.state) => unknown) => selector(storeMock.state)
}))

import StewardPage from './StewardPage'
import { STEWARD_TAB_PANEL_ID, stewardTabId } from './steward-tabs'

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
    attemptOf: null,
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
    hasRun: false,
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
      listTasks: vi.fn(async () => ({ tasks: [] })),
      listOutcomes: vi.fn(async () => ({ outcomes: [] })),
      listSchedules: vi.fn(async () => ({ schedules: [] })),
      // M4 §10: the outcomes section's projection; empty unless a test says otherwise.
      listOutcomeRows: vi.fn(async () => ({ rows: [] })),
      getRun: vi.fn(),
      setProjectPermission: vi.fn(),
      addNote: vi.fn(),
      setDecisionHandled: vi.fn(),
      listDecisions: vi.fn().mockResolvedValue({ decisions: [] }),
      // M5 §4.6/§4.7: the suggestions pane and the look block read on mount.
      listSuggestions: vi.fn(async () => ({ suggestions: [] })),
      listDismissedSuggestions: vi.fn(async () => ({ suggestions: [] })),
      dismissSuggestion: vi.fn(async () => ({ ok: true })),
      startSuggestion: vi.fn(async () => ({ goal: '' })),
      lookStatus: vi.fn(async () => ({ statuses: [] })),
      clearLookAroundPause: vi.fn(async () => ({ ok: true })),
      submitMessage: vi.fn(),
      humanAction: vi.fn(),
      onChanged: vi.fn((callback: (payload: StewardChangedPayload) => void) => {
        changeListener = callback
        return () => {
          changeListener = null
        }
      })
    },
    ui: {
      get: vi.fn().mockResolvedValue({ stewardActiveTab: undefined, lastSeenStewardAt: 0 }),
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
  storeMock.state.pendingStewardDecisionFocus = false
  storeMock.state.settings = {}
  storeMock.clearPendingStewardDecisionFocus.mockClear()
  storeMock.updateSettings.mockClear()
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

  it('wires the tab panel to the selected tab, so the tabs are not orphaned buttons', async () => {
    const { getByRole } = await renderPage()
    const panel = getByRole('tabpanel')
    const briefing = getByRole('tab', { name: 'Briefing' })
    expect(panel.getAttribute('id')).toBe(STEWARD_TAB_PANEL_ID)
    expect(panel.getAttribute('aria-labelledby')).toBe(stewardTabId('briefing'))
    expect(briefing.id).toBe(stewardTabId('briefing'))
    expect(briefing.getAttribute('aria-controls')).toBe(STEWARD_TAB_PANEL_ID)

    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await waitFor(() => {
      expect(getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(stewardTabId('ledger'))
    })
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

describe('StewardPage message entry', () => {
  it('keeps what was typed when the tab changes, on both tabs that offer it', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    const { getByRole, getByText } = await renderPage()
    expect(getByRole('tab', { name: 'Briefing' }).getAttribute('aria-selected')).toBe('true')

    fireEvent.change(getByRole('textbox', { name: 'Tell the steward' }), {
      target: { value: 'fix the flaky test' }
    })
    fireEvent.click(getByRole('tab', { name: 'Needs your call' }))
    await act(async () => {})
    expect(getByRole('textbox', { name: 'Tell the steward' })).toHaveProperty(
      'value',
      'fix the flaky test'
    )

    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await act(async () => {})
    // The ledger tab is not where work is started: no composer, and the draft is still the page's.
    expect(document.querySelector('textarea')).toBeNull()
    fireEvent.click(getByRole('tab', { name: 'Briefing' }))
    await act(async () => {})
    expect(getByRole('textbox', { name: 'Tell the steward' })).toHaveProperty(
      'value',
      'fix the flaky test'
    )
    expect(getByText('Tell the steward')).toBeTruthy()
  })

  it('sends the message through submitMessage with the one project selected', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.submitMessage.mockResolvedValue({ ok: true })
    const { getByRole } = await renderPage()

    fireEvent.change(getByRole('textbox', { name: 'Tell the steward' }), {
      target: { value: 'fix the flaky test' }
    })
    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Hand it over' }))
    })

    expect(harness.api.steward.submitMessage).toHaveBeenCalledWith({
      projectId: 'project-1',
      text: 'fix the flaky test'
    })
  })
})

describe('StewardPage pending decisions beyond the display window', () => {
  it('still opens on the decisions tab for a decision the session window no longer holds', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    // The display window is the newest sessions; the pending read is the whole ledger. `needs-human`
    // is terminal and never deleted, so an old blocker must not vanish with the window.
    harness.api.steward.listRuns.mockImplementation(async (args?: { onlyPending?: boolean }) =>
      args?.onlyPending === true
        ? { runs: [makeRun({ id: 'run-old', state: 'needs-human', updatedAt: 10 })] }
        : { runs: [makeRun({ id: 'run-new', state: 'finished', updatedAt: 900 })] }
    )
    const { container, getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
    expect(container.querySelector('[data-steward-decision-key="run:run-old"]')).not.toBeNull()
    expect(container.querySelector('[data-steward-decision-key="run:run-new"]')).toBeNull()
  })

  it('still lands on the decisions tab for an old pending launch failure', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockImplementation(async (args?: { onlyPending?: boolean }) =>
      args?.onlyPending === true
        ? { runs: [] }
        : { runs: [makeRun({ id: 'run-new', state: 'running', updatedAt: 900 })] }
    )
    harness.api.steward.listProjectEvents.mockImplementation(
      async (args?: { onlyPending?: boolean }) =>
        args?.onlyPending === true
          ? { events: [makeProjectEvent({ id: 99, at: 10 })] }
          : { events: [makeProjectEvent({ id: 100, kind: 'note', at: 900 })] }
    )
    const { container, getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
    expect(container.querySelector('[data-steward-decision-key="event:99"]')).not.toBeNull()
    expect(container.querySelector('[data-steward-decision-key="event:100"]')).toBeNull()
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
    // (Other ui.set traffic — the suggestions pane's seen-anchor write — is by design, so the
    // assertion is scoped to the tab patch, not to every call.)
    expect(harness.api.ui.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ stewardActiveTab: expect.any(String) })
    )
  })

  it('persists the tab the user picks', async () => {
    const { getByRole } = await renderPage()

    fireEvent.click(getByRole('tab', { name: 'Needs your call' }))
    await act(async () => {})

    expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe('true')
    expect(harness.api.ui.set).toHaveBeenCalledWith({ stewardActiveTab: 'decisions' })
  })
})

describe('StewardPage tab keyboard (§7.3)', () => {
  it('cycles to the next tab with ⌥→ and persists the pick', async () => {
    const { getByRole } = await renderPage()

    fireEvent.keyDown(getByRole('tab', { name: 'Briefing' }), {
      key: 'ArrowRight',
      altKey: true
    })
    await act(async () => {})

    expect(getByRole('tab', { name: 'Project ledger' }).getAttribute('aria-selected')).toBe('true')
    expect(harness.api.ui.set).toHaveBeenCalledWith({ stewardActiveTab: 'ledger' })
  })

  it('cycles back with ⌥← and wraps around both ends', async () => {
    const { getByRole } = await renderPage()

    fireEvent.keyDown(getByRole('tab', { name: 'Briefing' }), {
      key: 'ArrowLeft',
      altKey: true
    })
    await act(async () => {})
    // Briefing is the first tab: ⌥← wraps to the last one.
    expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe('true')
    expect(harness.api.ui.set).toHaveBeenCalledWith({ stewardActiveTab: 'decisions' })

    fireEvent.keyDown(getByRole('tab', { name: 'Needs your call' }), {
      key: 'ArrowRight',
      altKey: true
    })
    await act(async () => {})
    expect(getByRole('tab', { name: 'Briefing' }).getAttribute('aria-selected')).toBe('true')
    expect(harness.api.ui.set).toHaveBeenCalledWith({ stewardActiveTab: 'briefing' })
  })

  it('leaves a plain arrow outside the tablist to the pane under the focus', async () => {
    const { getByRole } = await renderPage()

    // Inside the tablist, plain ←/→ move between tabs (the APG default, pinned in
    // steward-tabs.test.tsx). Everywhere else — here the panel — a plain arrow stays the pane's.
    fireEvent.keyDown(getByRole('tabpanel'), { key: 'ArrowRight' })
    await act(async () => {})

    expect(getByRole('tab', { name: 'Briefing' }).getAttribute('aria-selected')).toBe('true')
    // Not "no write at all": the suggestions pane advances its seen anchor on its own read. What a
    // plain arrow must not do is persist a different tab.
    expect(harness.api.ui.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ stewardActiveTab: expect.anything() })
    )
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

  it('re-reads the ledger when the router pushes a decision change', async () => {
    await renderPage()
    const loadsAfterMount = harness.api.steward.listProjects.mock.calls.length
    vi.useFakeTimers()

    // A card written by the router is a judgement, not a run: it must still re-read the view.
    harness.pushChange({ scope: 'decision', projectId: 'project-1' })
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    vi.useRealTimers()

    expect(harness.api.steward.listProjects.mock.calls.length).toBe(loadsAfterMount + 1)
  })

  it('unsubscribes from ledger changes when the view unmounts', async () => {
    const { unmount } = await renderPage()
    expect(harness.hasChangeListener()).toBe(true)

    unmount()
    expect(harness.hasChangeListener()).toBe(false)
  })
})

describe('StewardPage briefing', () => {
  it('stays silent when nothing happened since the last visit and nothing waits', async () => {
    harness.api.ui.get.mockResolvedValue({ stewardActiveTab: undefined, lastSeenStewardAt: 1_000 })
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [makeRun({ state: 'finished', startedAt: 10, endedAt: 20, updatedAt: 20 })]
    })
    const { getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Briefing' })).toBeTruthy()
    })
    expect(getByRole('tab', { name: 'Briefing' }).getAttribute('aria-selected')).toBe('true')
    expect(document.body.textContent).not.toContain('Since you last looked')
    expect(document.body.textContent).not.toContain('The ledger already holds this')
  })

  it('reads out what happened while the person was away', async () => {
    harness.api.ui.get.mockResolvedValue({ stewardActiveTab: undefined, lastSeenStewardAt: 1_000 })
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [
        makeRun({
          id: 'run-1',
          state: 'finished',
          startedAt: 900,
          endedAt: 1_200,
          updatedAt: 1_200
        })
      ]
    })
    // Already answered: it is still a failure that happened, but it does not pull the view to the
    // decisions tab, so the briefing stays on screen.
    harness.api.steward.listProjectEvents.mockResolvedValue({
      events: [makeProjectEvent({ id: 4, kind: 'launch-failed', at: 1_300, handled: true })]
    })
    const { getByRole, getByText } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Briefing' }).getAttribute('aria-selected')).toBe('true')
    })
    expect(getByText('Since you last looked')).toBeTruthy()
    expect(getByText('One launch failed before it started')).toBeTruthy()
    expect(getByText('One session ended')).toBeTruthy()
  })

  it('says what the ledger holds when the view has never been opened before', async () => {
    harness.api.ui.get.mockResolvedValue({ stewardActiveTab: undefined, lastSeenStewardAt: 0 })
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [makeRun({ id: 'run-1', state: 'finished', startedAt: 10, endedAt: 20, updatedAt: 20 })]
    })
    const { getByText } = await renderPage()

    await waitFor(() => {
      expect(getByText('The ledger already holds this')).toBeTruthy()
    })
    expect(getByText('One session started')).toBeTruthy()
  })
})

describe('StewardPage briefing read failure', () => {
  it('names an unreadable visit anchor instead of showing a silent briefing', async () => {
    harness.api.ui.get.mockRejectedValue(new Error('ipc unavailable'))
    const { container, getByRole } = await renderPage()

    const alert = await waitFor(() => getByRole('alert'))
    expect(alert.textContent).toBe('The briefing could not be read.')
    expect(container.textContent).not.toContain('Since you last looked')
    expect(container.textContent).not.toContain('The ledger already holds this')
  })
})

describe('StewardPage briefing beyond the display window', () => {
  it('still reports a decision the session window has moved past, instead of going silent', async () => {
    harness.api.ui.get.mockResolvedValue({ stewardActiveTab: undefined, lastSeenStewardAt: 1_000 })
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    // Nothing new in the window; the only decision is older than it.
    harness.api.steward.listRuns.mockImplementation(async (args?: { onlyPending?: boolean }) =>
      args?.onlyPending === true
        ? {
            runs: [
              makeRun({
                id: 'run-old',
                state: 'needs-human',
                startedAt: 10,
                endedAt: 20,
                updatedAt: 20
              })
            ]
          }
        : { runs: [] }
    )
    const { getByRole, getByText } = await renderPage()

    // The pending count still pulls the entry rule to 待你拍板; the briefing tab must still speak.
    await waitFor(() => {
      expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
    fireEvent.click(getByRole('tab', { name: 'Briefing' }))
    await act(async () => {})

    expect(getByText('Since you last looked')).toBeTruthy()
    expect(getByText('One earlier decision still waits for you')).toBeTruthy()
  })
})

describe('StewardPage visit anchor', () => {
  it('records the moment the view is left, so the next visit has an anchor', async () => {
    const { unmount } = await renderPage()
    await waitFor(() => {
      expect(harness.api.ui.get).toHaveBeenCalled()
    })
    expect(harness.api.ui.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ lastSeenStewardAt: expect.any(Number) })
    )

    unmount()

    await waitFor(() => {
      expect(harness.api.ui.set).toHaveBeenCalledWith({ lastSeenStewardAt: expect.any(Number) })
    })
  })
})

describe('StewardPage decision focus', () => {
  it('lands on the decisions tab and highlights the newest decision when a notification asks', async () => {
    storeMock.state.pendingStewardDecisionFocus = true
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [makeRun({ id: 'run-1', state: 'needs-human', updatedAt: 50 })]
    })
    const { container, getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Needs your call' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
    // The mark is a position on the newest row, not a deep link to one fact inside it.
    const highlighted = container.querySelector('[data-steward-focus="true"]')
    expect(highlighted).not.toBeNull()
    expect(highlighted?.getAttribute('data-steward-decision-key')).toBe('run:run-1')
    // The intent is consumed, not stored: a later entry must fall back to the entry rule.
    expect(storeMock.clearPendingStewardDecisionFocus).toHaveBeenCalled()
  })

  it('leaves the user on their own tab when nothing asked for the decisions list', async () => {
    harness.api.ui.get.mockResolvedValue({ stewardActiveTab: 'ledger', lastSeenStewardAt: 0 })
    const { container, getByRole } = await renderPage()

    await waitFor(() => {
      expect(getByRole('tab', { name: 'Project ledger' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    })
    expect(container.querySelector('[data-steward-focus="true"]')).toBeNull()
    expect(storeMock.clearPendingStewardDecisionFocus).not.toHaveBeenCalled()
  })
})

describe('StewardPage settings (§9)', () => {
  it('opens the budget block from the gear and closes it on a tab click', async () => {
    const { container, getByRole } = await renderPage()
    const gear = getByRole('button', { name: 'Steward settings' })

    fireEvent.click(gear)
    expect(container.textContent).toContain('Steward settings')
    expect(container.textContent).toContain('Enable dollar budget')
    expect(gear.getAttribute('aria-pressed')).toBe('true')

    // Mutation: keep the pane open over the chosen tab → the person cannot get back to the ledger.
    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    expect(container.textContent).not.toContain('Enable dollar budget')
    expect(gear.getAttribute('aria-pressed')).toBe('false')
  })

  it('writes the budget block through the store, not the ledger', async () => {
    const { getByRole } = await renderPage()
    fireEvent.click(getByRole('button', { name: 'Steward settings' }))

    // The pane now holds one master switch per settings block; the budget one is named by its label.
    fireEvent.click(getByRole('checkbox', { name: 'Enable dollar budget' }))
    expect(storeMock.updateSettings).toHaveBeenCalledWith({
      stewardBudget: { enabled: true }
    })
  })

  it('writes the GitHub watch block through the store', async () => {
    const { getByRole } = await renderPage()
    fireEvent.click(getByRole('button', { name: 'Steward settings' }))

    fireEvent.click(getByRole('checkbox', { name: 'Watch GitHub' }))
    expect(storeMock.updateSettings).toHaveBeenCalledWith({
      stewardGithub: { enabled: true }
    })
  })

  it('writes the IM block through the store', async () => {
    const { getByRole } = await renderPage()
    fireEvent.click(getByRole('button', { name: 'Steward settings' }))

    fireEvent.click(getByRole('checkbox', { name: 'Listen on IM' }))
    expect(storeMock.updateSettings).toHaveBeenCalledWith({
      stewardIm: { enabled: true }
    })
  })

  it('closes the settings pane when a notification asks for a card', async () => {
    const { container, getByRole, rerender } = await renderPage()
    fireEvent.click(getByRole('button', { name: 'Steward settings' }))
    expect(container.textContent).toContain('Enable dollar budget')

    // Mutation: leave the pane open → the notification is consumed but the person still sees
    // settings instead of the card they were sent to.
    storeMock.state.pendingStewardDecisionFocus = true
    rerender(<StewardPage />)
    await act(async () => {})

    expect(container.textContent).not.toContain('Enable dollar budget')
    expect(selectedTabName(getByRole)).toBe('Needs your call')
  })
})

// @vitest-environment happy-dom

/**
 * The ledger pane's contract: recent-activity order (§8), click/Enter selection (§7.3, Enter only —
 * the rest is Task 9), the R11 mixed timeline, the D-M2-4 sensitive opt-in and the D-M2-1 tier copy.
 */

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  StewardChangedPayload,
  StewardListRunsArgs,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import StewardPage from './StewardPage'
import { RUNS_LIMIT } from './steward-ledger-read'

function makeProject(overrides: Partial<StewardProjectView> = {}): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::/work/orca',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1,
    ...overrides
  }
}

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

function makeEvent(overrides: Partial<StewardProjectEventView> = {}): StewardProjectEventView {
  return {
    id: 1,
    projectId: 'project-1',
    kind: 'note',
    at: 10,
    payloadBytes: 2,
    payload: '{"text":"hello"}',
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
      listOutcomeRows: vi.fn(async () => ({ rows: [] })),
      getRun: vi.fn(),
      setProjectPermission: vi.fn().mockResolvedValue({ ok: true }),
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
      get: vi.fn().mockResolvedValue({ stewardActiveTab: 'ledger' }),
      set: vi.fn().mockResolvedValue(undefined)
    }
  }
  return {
    api,
    pushChange(payload: StewardChangedPayload): void {
      act(() => {
        changeListener?.(payload)
      })
    }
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

async function renderLedger() {
  const result = render(<StewardPage />)
  await act(async () => {})
  return result
}

const projectButton = (name: string): HTMLElement => {
  const button = [...document.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.startsWith(name) === true
  )
  if (!button) {
    throw new Error(`no project button starting with ${name}`)
  }
  return button
}

function detailArticle(): HTMLElement {
  const article = document.querySelector('article')
  if (!article) {
    throw new Error('no detail rendered')
  }
  return article
}

function permissionSelect(): HTMLSelectElement {
  const select = document.querySelector('select')
  if (!select) {
    throw new Error('no permission select rendered')
  }
  return select
}

describe('StewardLedgerPane order', () => {
  it('lists projects by recent activity, newest first', async () => {
    harness.api.steward.listProjects.mockResolvedValue({
      projects: [
        makeProject({ id: 'stale', worktreeId: 'repo::/work/stale' }),
        makeProject({ id: 'fresh', worktreeId: 'repo::/work/fresh' })
      ]
    })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [
        makeRun({ id: 'run-stale', projectId: 'stale', updatedAt: 10 }),
        makeRun({ id: 'run-fresh', projectId: 'fresh', updatedAt: 900 })
      ]
    })
    const { container } = await renderLedger()

    const names = [...container.querySelectorAll('ul[role="list"] button')].map(
      (button) => button.textContent
    )
    expect(names[0]).toContain('fresh')
    expect(names[1]).toContain('stale')
    // The freshest project is the one the pane opens on.
    expect(detailArticle().textContent).toContain('fresh')
  })

  it('counts a project event as activity too', async () => {
    harness.api.steward.listProjects.mockResolvedValue({
      projects: [
        makeProject({ id: 'quiet', worktreeId: 'repo::/work/quiet' }),
        makeProject({ id: 'noted', worktreeId: 'repo::/work/noted' })
      ]
    })
    harness.api.steward.listProjectEvents.mockResolvedValue({
      events: [makeEvent({ projectId: 'noted', at: 700 })]
    })
    const { container } = await renderLedger()

    const names = [...container.querySelectorAll('ul[role="list"] button')].map(
      (button) => button.textContent
    )
    expect(names[0]).toContain('noted')
  })
})

describe('StewardProjectDetail keyboard navigation (§7.3)', () => {
  const row = (id: string): HTMLButtonElement => {
    const element = document.querySelector(`[data-steward-project-row="${id}"]`)
    if (!(element instanceof HTMLButtonElement)) {
      throw new Error(`no project row ${id}`)
    }
    return element
  }

  async function renderThreeProjects(): Promise<void> {
    harness.api.steward.listProjects.mockResolvedValue({
      projects: [
        makeProject({ id: 'fresh', worktreeId: 'repo::/work/fresh' }),
        makeProject({ id: 'middle', worktreeId: 'repo::/work/middle' }),
        makeProject({ id: 'stale', worktreeId: 'repo::/work/stale' })
      ]
    })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [
        makeRun({ id: 'run-fresh', projectId: 'fresh', updatedAt: 900 }),
        makeRun({ id: 'run-middle', projectId: 'middle', updatedAt: 500 }),
        makeRun({ id: 'run-stale', projectId: 'stale', updatedAt: 100 })
      ]
    })
    await renderLedger()
  }

  it('moves selection and DOM focus with ↓/↑, stopping at the ends', async () => {
    await renderThreeProjects()
    const first = row('fresh')
    first.focus()
    expect(document.activeElement).toBe(first)
    expect(first.tabIndex).toBe(0)
    expect(row('middle').tabIndex).toBe(-1)

    fireEvent.keyDown(first, { key: 'ArrowDown' })
    await act(async () => {})
    expect(document.activeElement).toBe(row('middle'))
    expect(row('middle').getAttribute('aria-current')).toBe('true')
    expect(detailArticle().textContent).toContain('middle')
    expect(row('fresh').tabIndex).toBe(-1)
    expect(row('middle').tabIndex).toBe(0)

    fireEvent.keyDown(row('middle'), { key: 'ArrowDown' })
    await act(async () => {})
    expect(document.activeElement).toBe(row('stale'))
    expect(detailArticle().textContent).toContain('stale')

    // The list stops at its last row; it does not wrap around and lose the user's place.
    fireEvent.keyDown(row('stale'), { key: 'ArrowDown' })
    await act(async () => {})
    expect(document.activeElement).toBe(row('stale'))

    fireEvent.keyDown(row('stale'), { key: 'ArrowUp' })
    await act(async () => {})
    expect(document.activeElement).toBe(row('middle'))
    expect(detailArticle().textContent).toContain('middle')
  })

  it('leaves a modified arrow to the platform', async () => {
    await renderThreeProjects()
    fireEvent.keyDown(row('fresh'), { key: 'ArrowDown', altKey: true })
    await act(async () => {})
    expect(detailArticle().textContent).toContain('fresh')
    expect(row('fresh').getAttribute('aria-current')).toBe('true')

    fireEvent.keyDown(row('fresh'), { key: 'ArrowDown', metaKey: true })
    await act(async () => {})
    expect(detailArticle().textContent).toContain('fresh')
    expect(row('fresh').getAttribute('aria-current')).toBe('true')
  })

  it('opens the detail on Enter from a focused row', async () => {
    await renderThreeProjects()
    expect(detailArticle().textContent).toContain('fresh')

    fireEvent.keyDown(row('stale'), { key: 'Enter' })
    await act(async () => {})
    expect(row('stale').getAttribute('aria-current')).toBe('true')
    expect(document.activeElement).toBe(row('stale'))
    expect(detailArticle().textContent).toContain('stale')
  })

  it('returns from the detail on Esc, with focus back on its project row', async () => {
    await renderThreeProjects()
    const detail = detailArticle()
    const select = detail.querySelector('select')
    expect(select).not.toBeNull()

    // A select owns its own keys (its popup uses arrows and Esc); the pane must not steal that Esc.
    ;(select as HTMLSelectElement).focus()
    fireEvent.keyDown(select as HTMLSelectElement, { key: 'Escape' })
    await act(async () => {})
    expect(document.activeElement).toBe(select)

    const checkbox = detail.querySelector('button[role="checkbox"]')
    expect(checkbox).not.toBeNull()
    ;(checkbox as HTMLElement).focus()
    fireEvent.keyDown(checkbox as HTMLElement, { key: 'Escape' })
    await act(async () => {})
    expect(document.activeElement).toBe(row('fresh'))
  })
})

describe('StewardProjectDetail', () => {
  async function renderTwoProjects(): Promise<void> {
    harness.api.steward.listProjects.mockResolvedValue({
      projects: [
        makeProject({ id: 'project-1', worktreeId: 'repo::/work/orca' }),
        makeProject({ id: 'project-2', worktreeId: 'repo::/work/other' })
      ]
    })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [makeRun({ id: 'run-1', projectId: 'project-1', updatedAt: 900 })]
    })
    await renderLedger()
  }

  it('switches the detail on click and on Enter', async () => {
    await renderTwoProjects()
    expect(detailArticle().textContent).toContain('orca')

    fireEvent.click(projectButton('other'))
    await act(async () => {})
    expect(detailArticle().textContent).toContain('other')

    fireEvent.keyDown(projectButton('orca'), { key: 'Enter' })
    await act(async () => {})
    expect(detailArticle().textContent).toContain('orca')
  })

  it('shows each session as a row with state, start, last activity and exit reason', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [
        makeRun({
          id: 'run-1',
          state: 'failed',
          taskId: 'task-manual',
          startedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
          updatedAt: Date.UTC(2026, 0, 2, 4, 5, 6),
          endedAt: Date.UTC(2026, 0, 2, 4, 5, 6),
          exit: { code: 1, cause: { kind: 'exited', exitCode: 1 } }
        })
      ]
    })
    const { container } = await renderLedger()

    const rows = container.querySelectorAll('section ul[role="list"] > li')
    expect(rows).toHaveLength(1)
    const row = rows[0]?.textContent ?? ''
    expect(row).toContain('Failed')
    expect(row).toContain('Started')
    expect(row).toContain('Last activity')
    expect(row).toContain('Exited with code 1')
    // §2: the fixed manual task must never masquerade as a session title.
    expect(container.textContent).not.toContain('task-manual')
    expect(container.textContent).not.toContain('手动会话')
  })

  it('renders the event history for a project that has no sessions', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listProjectEvents.mockResolvedValue({
      events: [
        makeEvent({
          id: 4,
          kind: 'launch-failed',
          at: 40,
          // The production payload shape, verbatim (`AgentLaunchFailure`).
          payload: JSON.stringify({
            reason: 'agent_session_exited_during_start',
            cause: { kind: 'exited', exitCode: 1 }
          })
        })
      ]
    })
    const { container, getByRole } = await renderLedger()
    // A launch-failed event is a pending decision, so §7.1 opens on that tab; the ledger is one click away.
    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await act(async () => {})

    const text = container.textContent ?? ''
    expect(text).toContain('No sessions recorded for this project yet.')
    expect(text).toContain('Launch failed')
    expect(text).toContain('The agent session exited during startup')
    expect(text).toContain('Exited with code 1')
    // Readable prose, not the JSON: the reason and the cause are words, and no key name survives.
    expect(text).not.toContain('agent_session_exited_during_start')
    expect(text).not.toContain('"kind"')
    expect(text).not.toContain('"cause"')
    expect(text).not.toContain('exitCode')
  })

  it('shows an unrecognised launch-failure reason verbatim rather than guessing', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listProjectEvents.mockResolvedValue({
      events: [
        makeEvent({ id: 4, kind: 'launch-failed', at: 40, payload: '{"reason":"pty_vanished"}' })
      ]
    })
    const { container, getByRole } = await renderLedger()
    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await act(async () => {})

    expect(container.textContent).toContain('pty_vanished')
  })

  it('writes a permission change in the ledger’s own tier labels', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listProjectEvents.mockResolvedValue({
      events: [
        makeEvent({
          id: 5,
          kind: 'permission-changed',
          at: 60,
          payload: '{"from":"standard","to":"full","actor":"user"}'
        })
      ]
    })
    const { container, getByRole } = await renderLedger()
    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await act(async () => {})

    const text = container.textContent ?? ''
    expect(text).toContain('Permission changed')
    expect(text).toContain('Standard → Full access')
    expect(text).not.toContain('standard → full')
  })

  it('says a needs-human session was judged by the ledger when no exit was recorded', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [makeRun({ id: 'run-1', state: 'needs-human', endedAt: null, exit: null })]
    })
    const { container, getByRole } = await renderLedger()
    // A needs-human session is a pending decision, so §7.1 opens elsewhere; the ledger is one click away.
    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await act(async () => {})

    const row = container.querySelector('section ul[role="list"] > li')?.textContent ?? ''
    expect(row).toContain('Needs a person')
    expect(row).toContain('The ledger stopped this session and recorded no exit')
    expect(row).not.toContain('Still running')
  })

  it('mixes project events and run lifecycle anchors newest first, each tagged with its source', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: [
        makeRun({
          id: 'run-1',
          startedAt: 100,
          endedAt: 400,
          exit: { code: 0, cause: { kind: 'exited', exitCode: 0 } }
        })
      ]
    })
    harness.api.steward.listProjectEvents.mockResolvedValue({
      events: [makeEvent({ id: 4, kind: 'note', at: 200, payload: '{"text":"a note"}' })]
    })
    await renderLedger()

    const history = document.querySelector('section[aria-labelledby] ol[role="list"]')
    const rows = [...(history?.querySelectorAll('li') ?? [])].map((row) => row.textContent ?? '')
    expect(rows).toHaveLength(3)
    expect(rows[0]).toContain('run')
    expect(rows[0]).toContain('Session ended')
    expect(rows[0]).toContain('Exited with code 0')
    expect(rows[1]).toContain('project')
    expect(rows[1]).toContain('a note')
    expect(rows[2]).toContain('run')
    expect(rows[2]).toContain('Session started')
  })

  it('keeps command and environment hidden until the opt-in is checked', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    // The baseline read answers with sensitive fields too — a contract violation by the IPC layer.
    // The view must still render by its own flag, never by what the rows happen to carry.
    const overzealousRun = makeRun({
      id: 'run-1',
      agentCommand: 'claude',
      agentArgs: '--dangerously-skip-permissions',
      agentEnv: { ANTHROPIC_API_KEY: 'sk-secret' },
      launchCommand: 'bash -lc launch-command-only-marker'
    })
    harness.api.steward.listRuns.mockImplementation(async (args: StewardListRunsArgs = {}) =>
      args.includeSensitive === true ? { runs: [overzealousRun] } : { runs: [overzealousRun] }
    )
    const { container, getByRole } = await renderLedger()

    expect(container.textContent).not.toContain('ANTHROPIC_API_KEY')
    expect(container.textContent).not.toContain('sk-secret')
    expect(container.textContent).not.toContain('--dangerously-skip-permissions')
    expect(container.textContent).not.toContain('launch-command-only-marker')
    // The warning sits next to the switch from the start, whether or not it is on (R12).
    expect(container.textContent).toContain('May contain prompts and secrets')
    expect(harness.api.steward.listRuns).not.toHaveBeenCalledWith(
      expect.objectContaining({ includeSensitive: true })
    )

    fireEvent.click(getByRole('checkbox'))
    await waitFor(() => {
      expect(container.textContent).toContain('ANTHROPIC_API_KEY')
    })
    expect(container.textContent).toContain('sk-secret')
    expect(container.textContent).toContain('--dangerously-skip-permissions')
    // `launchCommand` is one of the four sensitive fields; R12 renders only the other three.
    expect(container.textContent).not.toContain('launch-command-only-marker')
    expect(harness.api.steward.listRuns).toHaveBeenCalledWith({
      projectId: 'project-1',
      includeSensitive: true
    })

    fireEvent.click(getByRole('checkbox'))
    await waitFor(() => {
      expect(container.textContent).not.toContain('sk-secret')
    })
    expect(container.textContent).not.toContain('ANTHROPIC_API_KEY')
  })

  it('follows a newly recorded session while the opt-in is on', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    const stale = makeRun({
      id: 'run-1',
      updatedAt: 100,
      agentCommand: 'claude',
      agentEnv: { A: '1' }
    })
    const fresh = makeRun({
      id: 'run-2',
      updatedAt: 900,
      agentCommand: 'codex',
      agentEnv: { B: '2' }
    })
    harness.api.steward.listRuns.mockImplementation(async (args: StewardListRunsArgs = {}) =>
      args.includeSensitive === true ? { runs: [fresh, stale] } : { runs: [stale] }
    )
    const { container, getByRole } = await renderLedger()

    fireEvent.click(getByRole('checkbox'))
    await waitFor(() => {
      expect(container.textContent).toContain('A=1')
    })

    // The ledger gains a session; the pane must carry its command too, not leave a blank row.
    harness.api.steward.listRuns.mockImplementation(async (args: StewardListRunsArgs = {}) =>
      args.includeSensitive === true ? { runs: [fresh, stale] } : { runs: [fresh, stale] }
    )
    act(() => {
      harness.pushChange({ scope: 'run' })
    })

    await waitFor(() => {
      const rows = [...container.querySelectorAll('section ul[role="list"] > li')]
      expect(rows).toHaveLength(2)
      // The block keeps the pane's own order (most recently touched first).
      expect(rows[0]?.textContent).toContain('codex')
      expect(rows[0]?.textContent).toContain('B=2')
    })
    expect(container.textContent).not.toContain(
      'Commands and environment not loaded for this session.'
    )
  })

  it('says so per row when the opt-in read refuses, instead of leaving a blank line', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockImplementation(async (args: StewardListRunsArgs = {}) =>
      args.includeSensitive === true
        ? { error: { code: 'steward_ledger_unreadable' } }
        : { runs: [makeRun({ id: 'run-1' })] }
    )
    const { container, getByRole } = await renderLedger()

    fireEvent.click(getByRole('checkbox'))

    await waitFor(() => {
      expect(container.textContent).toContain(
        'Commands and environment not loaded for this session.'
      )
    })
    const row = container.querySelector('section ul[role="list"] > li')?.textContent ?? ''
    expect(row).toContain('Commands and environment not loaded for this session.')
  })
})

describe('StewardLedgerPane display window', () => {
  it('says so when the session list is at its limit, so the list never claims to be the ledger', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockResolvedValue({
      runs: Array.from({ length: RUNS_LIMIT }, (_, index) =>
        makeRun({ id: `run-${String(index)}`, updatedAt: index })
      )
    })
    const { container } = await renderLedger()

    expect(container.textContent).toContain(
      `Only the most recent ${String(RUNS_LIMIT)} sessions are listed.`
    )
  })

  it('says nothing while the whole ledger fits in the window', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.listRuns.mockResolvedValue({ runs: [makeRun({ id: 'run-1' })] })
    const { container } = await renderLedger()

    expect(container.textContent).not.toContain('Only the most recent')
  })
})

describe('StewardPermissionSelect', () => {
  it('writes the level and refreshes the ledger', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    await renderLedger()
    const loadsBefore = harness.api.steward.listProjects.mock.calls.length

    fireEvent.change(permissionSelect(), { target: { value: 'full' } })

    await waitFor(() => {
      expect(harness.api.steward.setProjectPermission).toHaveBeenCalledWith({
        projectId: 'project-1',
        level: 'full'
      })
    })
    await waitFor(() => {
      expect(harness.api.steward.listProjects.mock.calls.length).toBeGreaterThan(loadsBefore)
    })
    expect(detailArticle().textContent).not.toContain(
      'For attended use; restrictions are not enforced unattended'
    )
  })

  it('marks the restricted tier as attended-only and records the tier regardless (D-M2-1)', async () => {
    harness.api.steward.listProjects.mockResolvedValue({
      projects: [makeProject({ permissionLevel: 'restricted' })]
    })
    await renderLedger()

    const detail = detailArticle()
    expect(detail.textContent).toContain(
      'For attended use; restrictions are not enforced unattended'
    )
    expect(detail.textContent).toContain(
      'This setting does not change any launch permission today; it is a record only.'
    )
    expect(permissionSelect().value).toBe('restricted')
  })

  it('names a missing project when the write is refused', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.setProjectPermission.mockResolvedValue({
      error: { code: 'steward_project_not_found' }
    })
    await renderLedger()

    fireEvent.change(permissionSelect(), { target: { value: 'full' } })

    await waitFor(() => {
      expect(detailArticle().textContent).toContain(
        'The ledger no longer knows this project, so the level was not saved.'
      )
    })
    // A refused write must not pretend the recorded level moved.
    expect(permissionSelect().value).toBe('standard')
  })

  it('names the closed ledger separately, and falls back to generic copy for the rest', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.setProjectPermission.mockResolvedValue({
      error: { code: 'steward_ledger_unavailable' }
    })
    await renderLedger()

    fireEvent.change(permissionSelect(), { target: { value: 'full' } })
    await waitFor(() => {
      expect(detailArticle().textContent).toContain(
        'The ledger is not open on this machine, so the level was not saved.'
      )
    })
    expect(detailArticle().textContent).not.toContain(
      'The ledger no longer knows this project, so the level was not saved.'
    )

    cleanup()
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.setProjectPermission.mockResolvedValue({
      error: { code: 'steward_invalid_input' }
    })
    await renderLedger()

    fireEvent.change(permissionSelect(), { target: { value: 'full' } })
    await waitFor(() => {
      expect(detailArticle().textContent).toContain('The permission level could not be saved.')
    })
  })
})

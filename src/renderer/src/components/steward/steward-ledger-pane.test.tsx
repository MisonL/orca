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
      setProjectPermission: vi.fn().mockResolvedValue({ ok: true }),
      addNote: vi.fn(),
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
          payload: '{"reason":"agent exited during startup"}'
        })
      ]
    })
    const { container, getByRole } = await renderLedger()
    // A launch-failed event is a pending decision, so §7.1 opens on that tab; the ledger is one click away.
    fireEvent.click(getByRole('tab', { name: 'Project ledger' }))
    await act(async () => {})

    expect(container.textContent).toContain('No sessions recorded for this project yet.')
    expect(container.textContent).toContain('Launch failed')
    expect(container.textContent).toContain('agent exited during startup')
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
    harness.api.steward.listRuns.mockImplementation(async (args: StewardListRunsArgs = {}) =>
      args.includeSensitive === true
        ? {
            runs: [
              makeRun({
                id: 'run-1',
                agentCommand: 'claude',
                agentArgs: '--dangerously-skip-permissions',
                agentEnv: { ANTHROPIC_API_KEY: 'sk-secret' }
              })
            ]
          }
        : { runs: [makeRun({ id: 'run-1' })] }
    )
    const { container, getByRole } = await renderLedger()

    expect(container.textContent).not.toContain('ANTHROPIC_API_KEY')
    expect(container.textContent).not.toContain('sk-secret')
    expect(container.textContent).not.toContain('--dangerously-skip-permissions')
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
    expect(harness.api.steward.listRuns).toHaveBeenCalledWith({
      projectId: 'project-1',
      includeSensitive: true
    })

    fireEvent.click(getByRole('checkbox'))
    await waitFor(() => {
      expect(container.textContent).not.toContain('sk-secret')
    })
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

  it('reports a refused write without pretending the level changed', async () => {
    harness.api.steward.listProjects.mockResolvedValue({ projects: [makeProject()] })
    harness.api.steward.setProjectPermission.mockResolvedValue({
      error: { code: 'steward_project_not_found' }
    })
    await renderLedger()

    fireEvent.change(permissionSelect(), { target: { value: 'full' } })

    await waitFor(() => {
      expect(detailArticle().textContent).toContain('The permission level could not be saved.')
    })
    expect(permissionSelect().value).toBe('standard')
  })
})

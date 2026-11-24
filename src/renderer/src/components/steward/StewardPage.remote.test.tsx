// @vitest-environment happy-dom

/**
 * The steward page's data source (M4 §6.4): the page can show the steward that lives on a paired
 * environment, and switching to it replaces the body without pretending the two instances are one.
 */
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StewardProjectView } from '../../../../shared/steward-view-types'

const storeMock = vi.hoisted(() => ({
  state: {
    pendingStewardDecisionFocus: false,
    clearPendingStewardDecisionFocus: vi.fn(),
    settings: {} as { stewardBudget?: Record<string, unknown> },
    updateSettings: vi.fn(async () => {}),
    runtimeEnvironments: [] as {
      id: string
      name: string
    }[]
  }
}))

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: typeof storeMock.state) => unknown) => selector(storeMock.state)
}))

import StewardPage from './StewardPage'

function project(): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::main',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1
  }
}

function createApi(overrides: Record<string, unknown> = {}): void {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    ui: {
      get: vi.fn(async () => ({ stewardActiveTab: 'briefing', lastSeenStewardAt: 1 })),
      set: vi.fn(async () => {})
    },
    steward: {
      listProjects: vi.fn(async () => ({ projects: [project()] })),
      listProjectEvents: vi.fn(async () => ({ events: [] })),
      listRuns: vi.fn(async () => ({ runs: [], unpricedEndedRuns: 0, budgetBasis: null })),
      listTasks: vi.fn(async () => ({ tasks: [] })),
      listSchedules: vi.fn(async () => ({ schedules: [] })),
      listOutcomes: vi.fn(async () => ({ outcomes: [] })),
      listOutcomeRows: vi.fn(async () => ({ rows: [] })),
      listDecisions: vi.fn(async () => ({ decisions: [] })),
      onChanged: vi.fn(() => () => {}),
      remoteRead: vi.fn(async () => ({
        reachable: true as const,
        result: {
          ledgerMaxUpdatedAt: 1,
          projects: 1,
          openRuns: 0,
          pendingDecisions: 0,
          pendingCards: 0,
          budgetBasis: null,
          rows: []
        }
      })),
      remoteAnswer: vi.fn(async () => ({ ok: true as const })),
      ...overrides
    }
  }
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  createApi()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the steward page data source', () => {
  it('offers no source picker until an environment is paired', async () => {
    storeMock.state.runtimeEnvironments = []
    const { container } = render(<StewardPage />)
    await act(async () => {})
    expect(container.querySelector('[data-steward-source]')).toBeNull()
  })

  it('shows the remote pane instead of the local tabs when an environment is chosen', async () => {
    storeMock.state.runtimeEnvironments = [{ id: 'env-1', name: 'Build box' }]
    const { container } = render(<StewardPage />)
    await act(async () => {})
    const select = container.querySelector('[data-steward-source]') as HTMLSelectElement
    expect(select).not.toBeNull()
    // Mutation: render the remote pane beside the local tabs → the tablist is still there.
    await act(async () => {
      select.value = 'env-1'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const pane = () => container.querySelector('[data-steward-remote-pane]')
    await waitFor(() => expect(pane()).not.toBeNull())
    expect(container.querySelector('[role="tablist"]')).toBeNull()
    // The pane names the instance it is showing.
    expect(pane()?.textContent).toContain('Build box')
  })

  it('names the instance as independently dispatching, never as this machine', async () => {
    storeMock.state.runtimeEnvironments = [{ id: 'env-1', name: 'Build box' }]
    const { container } = render(<StewardPage />)
    await act(async () => {})
    const select = container.querySelector('[data-steward-source]') as HTMLSelectElement
    await act(async () => {
      select.value = 'env-1'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-pane]')).not.toBeNull()
    )
    // Mutation: drop the independence sentence → the person reads two ledgers as one.
    expect(container.querySelector('[data-steward-remote-independent]')).not.toBeNull()
  })
})

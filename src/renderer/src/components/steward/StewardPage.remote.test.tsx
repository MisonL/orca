// @vitest-environment happy-dom

/**
 * The steward page's data source (M4 §6.4): the page can show the steward that lives on a paired
 * environment, and switching to it replaces the body without pretending the two instances are one.
 */
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StewardProjectView } from '../../../../shared/steward-view-types'

const storeMock = vi.hoisted(() => {
  const settings: {
    stewardBudget?: Record<string, unknown>
    stewardGithub?: Record<string, unknown>
    stewardIm?: Record<string, unknown>
  } = {}
  return {
    state: {
      pendingStewardDecisionFocus: false,
      clearPendingStewardDecisionFocus: vi.fn(),
      settings,
      updateSettings: vi.fn(async () => {}),
      runtimeEnvironments: [] as {
        id: string
        name: string
      }[]
    }
  }
})

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: typeof storeMock.state) => unknown) => selector(storeMock.state)
}))

import StewardPage from './StewardPage'

/** The two persisted-UI calls the page makes for its own source; identity matters to the assertions. */
const uiGet = vi.fn<(input?: unknown) => Promise<Record<string, unknown>>>()
const uiSet = vi.fn<(patch: Record<string, unknown>) => Promise<void>>()

function project(): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::main',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1
  }
}

let environmentRender: { id: string; name: string }[] = []

function createApi(overrides: Record<string, unknown> = {}): void {
  const steward = {
    listProjects: vi.fn(async () => ({ projects: [project()] })),
    listProjectEvents: vi.fn(async () => ({ events: [] })),
    listRuns: vi.fn(async () => ({ runs: [], unpricedEndedRuns: 0, budgetBasis: null })),
    listTasks: vi.fn(async () => ({ tasks: [] })),
    listSchedules: vi.fn(async () => ({ schedules: [] })),
    listOutcomes: vi.fn(async () => ({ outcomes: [] })),
    listOutcomeRows: vi.fn(async () => ({ rows: [] })),
    listDecisions: vi.fn(async () => ({ decisions: [] })),
    // M5 §4.6/§4.7: the suggestions pane and the look block read on mount.
    listSuggestions: vi.fn(async () => ({ suggestions: [] })),
    listDismissedSuggestions: vi.fn(async () => ({ suggestions: [] })),
    dismissSuggestion: vi.fn(async () => ({ ok: true })),
    startSuggestion: vi.fn(async () => ({ goal: '' })),
    lookStatus: vi.fn(async () => ({ statuses: [] })),
    clearLookAroundPause: vi.fn(async () => ({ ok: true })),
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
    remoteControl: vi.fn(async () => ({ ok: true as const })),
    ...overrides
  }
  Object.defineProperty(storeMock.state, 'runtimeEnvironments', {
    configurable: true,
    get: () => environmentRender,
    set: (next: { id: string; name: string }[]) => {
      environmentRender = next
    }
  })
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    ui: { get: uiGet, set: uiSet },
    steward
  }
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  storeMock.state.runtimeEnvironments = []
  uiGet.mockReset()
  uiGet.mockResolvedValue({ stewardActiveTab: 'briefing', lastSeenStewardAt: 1 })
  uiSet.mockReset()
  uiSet.mockResolvedValue(undefined)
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

  it('writes the choice so the page opens on the same source next time', async () => {
    storeMock.state.runtimeEnvironments = [{ id: 'env-1', name: 'Build box' }]
    const { container } = render(<StewardPage />)
    await act(async () => {})
    const select = container.querySelector('[data-steward-source]') as HTMLSelectElement
    await act(async () => {
      select.value = 'env-1'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    // Mutation: keep the choice in component state -> it is gone the moment the page remounts.
    await waitFor(() => expect(uiSet).toHaveBeenCalledWith({ stewardRemoteSource: 'env-1' }))
    // Choosing this machine again is a write too: an absent field would leave the old id in place.
    await act(async () => {
      select.value = ''
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await waitFor(() => expect(uiSet).toHaveBeenCalledWith({ stewardRemoteSource: 'local' }))
  })

  it('reopens on the remembered environment without a click', async () => {
    storeMock.state.runtimeEnvironments = [{ id: 'env-1', name: 'Build box' }]
    vi.mocked(uiGet).mockResolvedValue({
      stewardActiveTab: 'briefing',
      lastSeenStewardAt: 1,
      stewardRemoteSource: 'env-1'
    })
    const { container } = render(<StewardPage />)
    // Mutation: read the field but never restore from it -> the page comes back on its own steward.
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-pane]')).not.toBeNull()
    )
    expect(container.querySelector('[role="tablist"]')).toBeNull()
  })

  it('never pulls a click back to the remembered source', async () => {
    storeMock.state.runtimeEnvironments = [{ id: 'env-1', name: 'Build box' }]
    vi.mocked(uiGet).mockResolvedValue({
      stewardActiveTab: 'briefing',
      lastSeenStewardAt: 1,
      stewardRemoteSource: 'env-1'
    })
    const { container, rerender } = render(<StewardPage />)
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-pane]')).not.toBeNull()
    )
    const select = container.querySelector('[data-steward-source]') as HTMLSelectElement
    await act(async () => {
      select.value = ''
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    // A catalog update after the click (a new array, as the store hands it out): the restore must
    // not run again and undo the choice.
    environmentRender = [{ id: 'env-1', name: 'Build box' }]
    await act(async () => {
      rerender(<StewardPage />)
    })
    await waitFor(() => expect(container.querySelector('[role="tablist"]')).not.toBeNull())
    // Mutation: restore on every catalog/tab change instead of once -> the page snaps back to the
    // remembered environment the person just left, and the click looks like it did nothing.
    await act(async () => {})
    expect(container.querySelector('[data-steward-remote-pane]')).toBeNull()
  })

  it('falls back to this machine when the remembered environment is no longer paired', async () => {
    storeMock.state.runtimeEnvironments = [{ id: 'env-2', name: 'Other box' }]
    vi.mocked(uiGet).mockResolvedValue({
      stewardActiveTab: 'briefing',
      lastSeenStewardAt: 1,
      stewardRemoteSource: 'env-1'
    })
    const { container } = render(<StewardPage />)
    await act(async () => {})
    // Mutation: trust the stored id -> an unpaired environment greets every open with a refusal.
    // Asserted after the restore effect has run, so the absence below is its decision.
    expect(uiGet).toHaveBeenCalled()
    await waitFor(() => expect(container.querySelector('[role="tablist"]')).not.toBeNull())
    expect(container.querySelector('[data-steward-remote-pane]')).toBeNull()
    // The remembered id is not rewritten: a pairing that comes back restores the choice.
    expect(uiSet).not.toHaveBeenCalledWith({ stewardRemoteSource: 'local' })
  })

  it('words an unreadable window instead of rendering its readable-looking rows', async () => {
    storeMock.state.runtimeEnvironments = [{ id: 'env-1', name: 'Build box' }]
    createApi({
      remoteRead: vi.fn(async ({ method }: { method: string }) => ({
        reachable: true as const,
        result:
          method === 'steward.read.projects'
            ? {
                ledgerMaxUpdatedAt: 1,
                rows: [
                  {
                    projectRef: 'ref-cccccccccccccccccccccccccccccc',
                    displayName: '/Users/secret/atlas',
                    kind: 'git',
                    permissionLevel: 'standard',
                    autoPaused: false,
                    createdAt: 2
                  }
                ]
              }
            : {
                ledgerMaxUpdatedAt: 1,
                projects: 1,
                openRuns: 0,
                pendingDecisions: 0,
                pendingCards: 0,
                budgetBasis: null,
                rows: []
              }
      }))
    })
    const { container } = render(<StewardPage />)
    await act(async () => {})
    const select = container.querySelector<HTMLSelectElement>('[data-steward-source]')
    expect(select).not.toBeNull()
    if (select === null) {
      throw new Error('source picker missing')
    }
    await act(async () => {
      select.value = 'env-1'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    // Mutation: filter the malformed row out and merge the readable half -> no alert, and the
    // path-shaped name renders in this window under the host's banner.
    await waitFor(() => expect(container.textContent).toContain('cannot read'))
    expect(container.textContent).not.toContain('/Users/secret')
  })

  it('switching the source remounts the pane, so the old refusal does not follow', async () => {
    storeMock.state.runtimeEnvironments = [
      { id: 'env-1', name: 'Build box' },
      { id: 'env-2', name: 'Other box' }
    ]
    createApi({
      remoteControl: vi.fn(async () => ({ ok: false as const, delivered: true }))
    })
    const { container } = render(<StewardPage />)
    await act(async () => {})
    const select = container.querySelector<HTMLSelectElement>('[data-steward-source]')
    expect(select).not.toBeNull()
    if (select === null) {
      throw new Error('source picker missing')
    }
    await act(async () => {
      select.value = 'env-1'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await waitFor(() =>
      expect(container.querySelector('[data-steward-remote-pause]')).not.toBeNull()
    )
    const pause = container.querySelector<HTMLButtonElement>('[data-steward-remote-pause]')
    if (pause === null) {
      throw new Error('pause control missing')
    }
    await act(async () => {
      pause.click()
    })
    await waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('refused')
    )
    await act(async () => {
      select.value = 'env-2'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await waitFor(() =>
      expect(
        container
          .querySelector('[data-steward-remote-pane]')
          ?.getAttribute('data-steward-remote-pane')
      ).toBe('env-2')
    )
    // Mutation: render the pane without `key={remoteSource}` → nothing remounts (the pane does
    // not adjust state across sources by design), and env-1's refusal keeps showing under env-2.
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })
})

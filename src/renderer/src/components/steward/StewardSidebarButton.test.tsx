// @vitest-environment happy-dom

/**
 * The sidebar badge (§6.5): a persistent count of what waits for the person, drawn from the same
 * ledger read the decisions list uses, and absent when nothing waits — the badge is a reminder, not
 * decoration.
 */

import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StewardChangedPayload, StewardRunView } from '../../../../shared/steward-view-types'

const storeMock = vi.hoisted(() => ({
  state: {
    activeView: 'terminal',
    openStewardPage: vi.fn(),
    settings: { showStewardButton: true }
  }
}))

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: typeof storeMock.state) => unknown) => selector(storeMock.state)
}))

import { StewardSidebarButton } from '../sidebar/StewardSidebarButton'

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
    ...overrides
  }
}

function createHarness(runs: StewardRunView[]) {
  let changeListener: ((payload: StewardChangedPayload) => void) | null = null
  const state = { runs }
  const api = {
    steward: {
      listProjects: vi.fn().mockResolvedValue({ projects: [] }),
      listProjectEvents: vi.fn().mockResolvedValue({ events: [] }),
      listRuns: vi.fn(async () => ({ runs: state.runs })),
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
    }
  }
}

let harness: ReturnType<typeof createHarness>

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  harness = createHarness([makeRun()])
  window.api = harness.api as unknown as Window['api']
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('StewardSidebarButton badge', () => {
  it('shows the number of decisions waiting for a call', async () => {
    const { container, getByRole } = render(<StewardSidebarButton />)

    const badge = await waitFor(() => {
      const element = container.querySelector('[data-steward-badge]')
      expect(element?.textContent).toBe('1')
      return element
    })
    // §10: assistive tech must be able to read "1 decision waits", not just the digit.
    expect(badge?.getAttribute('role')).toBe('status')
    expect(badge?.getAttribute('aria-label')).toBe('1 decision waits for your call')
    expect(getByRole('status').textContent).toBe('1')
  })

  it('says "decisions" once more than one waits (R18: one literal key per number form)', async () => {
    harness = createHarness([makeRun(), makeRun({ id: 'run-2' })])
    window.api = harness.api as unknown as Window['api']
    const { container, getByRole } = render(<StewardSidebarButton />)

    const badge = await waitFor(() => {
      const element = container.querySelector('[data-steward-badge]')
      expect(element?.textContent).toBe('2')
      return element
    })
    expect(badge?.getAttribute('aria-label')).toBe('2 decisions wait for your call')
    expect(getByRole('status').textContent).toBe('2')
  })

  it('never counts an answered decision', async () => {
    harness = createHarness([makeRun({ handled: true })])
    window.api = harness.api as unknown as Window['api']
    const { container } = render(<StewardSidebarButton />)

    await waitFor(() => {
      expect(harness.api.steward.listRuns).toHaveBeenCalled()
    })
    expect(container.querySelector('[data-steward-badge]')?.textContent).toBe('')
  })

  it('follows the ledger when a decision appears', async () => {
    harness = createHarness([])
    window.api = harness.api as unknown as Window['api']
    const { container } = render(<StewardSidebarButton />)
    await waitFor(() => {
      expect(harness.api.steward.listRuns).toHaveBeenCalled()
    })
    expect(container.querySelector('[data-steward-badge]')?.textContent).toBe('')

    harness.state.runs = [makeRun(), makeRun({ id: 'run-2' })]
    vi.useFakeTimers()
    harness.pushChange()
    act(() => {
      vi.advanceTimersByTime(300)
    })
    vi.useRealTimers()

    await waitFor(() => {
      expect(container.querySelector('[data-steward-badge]')?.textContent).toBe('2')
    })
  })
})

// @vitest-environment happy-dom

/**
 * The suggestions pane (M5 §4.7): what a look left for a person to click. The behaviors pinned here
 * are the ones the flow depends on — 开始 answers the store's ask into the compose, 驳回 closes the
 * row and re-reads, and the unread count is measured against the stored `stewardSuggestionsSeenAt`
 * anchor and then advances it.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type {
  StewardListSuggestionsResult,
  StewardStartSuggestionResult
} from '../../../../shared/steward-look-view-types'
import { StewardSuggestionsPane } from './steward-suggestions-pane'

const listSuggestions = vi.fn<() => Promise<StewardListSuggestionsResult>>()
const dismissSuggestion = vi.fn<(args: { projectId: string; id: number }) => Promise<unknown>>()
const startSuggestion =
  vi.fn<(args: { projectId: string; id: number }) => Promise<StewardStartSuggestionResult>>()
const uiGet = vi.fn<() => Promise<{ stewardSuggestionsSeenAt?: number } | undefined>>()
const uiSet = vi.fn<(patch: Record<string, unknown>) => Promise<void>>()

let onStart: Mock<(goal: string) => void>

const ROW = {
  id: 7,
  projectId: 'p1',
  runId: 'r1',
  title: 'flake in build',
  why: 'the build failed twice today',
  ask: 'fix the retry loop',
  link: 'https://github.com/acme/app/issues/7',
  status: 'open' as const,
  createdAt: 2_000
}

beforeEach(() => {
  listSuggestions.mockReset()
  dismissSuggestion.mockReset()
  startSuggestion.mockReset()
  uiGet.mockReset()
  uiSet.mockReset()
  onStart = vi.fn()
  listSuggestions.mockResolvedValue({ suggestions: [ROW] })
  dismissSuggestion.mockResolvedValue({ ok: true })
  startSuggestion.mockResolvedValue({ goal: 'fix the retry loop' })
  uiGet.mockResolvedValue({ stewardSuggestionsSeenAt: 1_000 })
  uiSet.mockResolvedValue()
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    steward: { listSuggestions, dismissSuggestion, startSuggestion },
    ui: { get: uiGet, set: uiSet }
  }
})

afterEach(() => {
  cleanup()
})

const projectName = (id: string): string => (id === 'p1' ? 'atlas' : id)

describe('StewardSuggestionsPane', () => {
  it('renders the suggestion and hands the store’s ask to the compose on 开始', async () => {
    render(<StewardSuggestionsPane refreshKey={1} projectName={projectName} onStart={onStart} />)

    expect(await screen.findByText('flake in build')).toBeTruthy()
    expect(screen.getByText('the build failed twice today')).toBeTruthy()
    // One unread, measured against the stored anchor.
    expect(screen.getByText('1 new')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Start' }))

    await waitFor(() => expect(startSuggestion).toHaveBeenCalledWith({ projectId: 'p1', id: 7 }))
    await waitFor(() => expect(onStart).toHaveBeenCalledWith('fix the retry loop'))
  })

  it('dismisses through the RPC and re-reads the list', async () => {
    listSuggestions.mockResolvedValueOnce({ suggestions: [ROW] })
    listSuggestions.mockResolvedValue({ suggestions: [] })
    render(<StewardSuggestionsPane refreshKey={1} projectName={projectName} onStart={onStart} />)
    await screen.findByText('flake in build')

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

    await waitFor(() => expect(dismissSuggestion).toHaveBeenCalledWith({ projectId: 'p1', id: 7 }))
    expect(await screen.findByText('No suggestions right now.')).toBeTruthy()
    expect(listSuggestions.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('shows the empty copy and advances the seen anchor', async () => {
    listSuggestions.mockResolvedValue({ suggestions: [] })
    render(<StewardSuggestionsPane refreshKey={1} projectName={projectName} onStart={onStart} />)

    expect(await screen.findByText('No suggestions right now.')).toBeTruthy()
    await waitFor(() =>
      expect(uiSet).toHaveBeenCalledWith({ stewardSuggestionsSeenAt: expect.any(Number) })
    )
  })

  it('a failed read says so and renders nothing', async () => {
    listSuggestions.mockResolvedValue({ error: { code: 'steward_ledger_unreadable' } })
    const onReadFailed = vi.fn()
    const { container } = render(
      <StewardSuggestionsPane
        refreshKey={1}
        projectName={projectName}
        onStart={onStart}
        onReadFailed={onReadFailed}
      />
    )
    await waitFor(() => expect(onReadFailed).toHaveBeenCalledTimes(1))
    expect(container.firstChild).toBeNull()
  })
})

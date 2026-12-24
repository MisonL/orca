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
  StewardListDismissedSuggestionsResult,
  StewardListSuggestionsResult,
  StewardStartSuggestionResult
} from '../../../../shared/steward-look-view-types'
import { StewardSuggestionsPane } from './steward-suggestions-pane'

const listSuggestions = vi.fn<() => Promise<StewardListSuggestionsResult>>()
const dismissSuggestion =
  vi.fn<(args: { projectId: string; id: number; note?: string }) => Promise<unknown>>()
const listDismissedSuggestions = vi.fn<() => Promise<StewardListDismissedSuggestionsResult>>()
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
  createdAt: 2_000,
  resolvedAt: null,
  resolutionNote: ''
}

const DISMISSED_ROW = {
  id: 8,
  projectId: 'p1',
  runId: 'r0',
  title: 'old news',
  why: 'the reason it was raised',
  ask: 'do it',
  link: null,
  status: 'dismissed' as const,
  createdAt: 900,
  resolvedAt: 1_500,
  resolutionNote: 'already shipped upstream'
}

beforeEach(() => {
  listSuggestions.mockReset()
  dismissSuggestion.mockReset()
  startSuggestion.mockReset()
  uiGet.mockReset()
  uiSet.mockReset()
  onStart = vi.fn()
  listDismissedSuggestions.mockReset()
  listDismissedSuggestions.mockResolvedValue({ suggestions: [] })
  listSuggestions.mockResolvedValue({ suggestions: [ROW] })
  dismissSuggestion.mockResolvedValue({ ok: true })
  startSuggestion.mockResolvedValue({ goal: 'fix the retry loop' })
  uiGet.mockResolvedValue({ stewardSuggestionsSeenAt: 1_000 })
  uiSet.mockResolvedValue()
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    steward: { listSuggestions, dismissSuggestion, startSuggestion, listDismissedSuggestions },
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
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss anyway' }))

    await waitFor(() =>
      expect(dismissSuggestion).toHaveBeenCalledWith({ projectId: 'p1', id: 7, note: '' })
    )
    expect(await screen.findByText('No suggestions right now.')).toBeTruthy()
    expect(listSuggestions.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('expands the dismiss row instead of writing', async () => {
    render(<StewardSuggestionsPane refreshKey={1} projectName={projectName} onStart={onStart} />)
    await screen.findByText('flake in build')

    // Mutation: dropping the expand step (click writes straight away) → the call-count assertion reddens.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dismissSuggestion).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('Why are you skipping this? (optional)')).toBeTruthy()
  })

  it('sends a typed note unchanged', async () => {
    render(<StewardSuggestionsPane refreshKey={1} projectName={projectName} onStart={onStart} />)
    await screen.findByText('flake in build')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    fireEvent.change(screen.getByPlaceholderText('Why are you skipping this? (optional)'), {
      target: { value: 'already shipped' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss anyway' }))
    await waitFor(() =>
      expect(dismissSuggestion).toHaveBeenCalledWith({
        projectId: 'p1',
        id: 7,
        note: 'already shipped'
      })
    )
  })

  it('cancel writes nothing and collapses', async () => {
    render(<StewardSuggestionsPane refreshKey={1} projectName={projectName} onStart={onStart} />)
    await screen.findByText('flake in build')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dismissSuggestion).not.toHaveBeenCalled()
    expect(screen.queryByPlaceholderText('Why are you skipping this? (optional)')).toBeNull()
  })

  it('a refused dismissal says so and keeps the row expanded', async () => {
    dismissSuggestion.mockResolvedValue({ error: { code: 'steward_invalid_input' } })
    render(<StewardSuggestionsPane refreshKey={1} projectName={projectName} onStart={onStart} />)
    await screen.findByText('flake in build')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss anyway' }))

    expect(await screen.findByText(/could not be dismissed/)).toBeTruthy()
    expect(screen.getByPlaceholderText('Why are you skipping this? (optional)')).toBeTruthy()
  })

  it('shows dismissed rows with their notes under a collapsed group', async () => {
    listDismissedSuggestions.mockResolvedValue({ suggestions: [DISMISSED_ROW] })
    render(<StewardSuggestionsPane refreshKey={1} projectName={projectName} onStart={onStart} />)
    await screen.findByText('flake in build')

    const toggle = await screen.findByRole('button', { name: 'Dismissed (1)' })
    expect(screen.queryByText('old news')).toBeNull()
    expect(screen.queryByText('already shipped upstream')).toBeNull()
    fireEvent.click(toggle)
    expect(await screen.findByText('old news')).toBeTruthy()
    expect(screen.getByText('already shipped upstream')).toBeTruthy()
  })

  it('the dismissed group is absent when the store has none', async () => {
    render(<StewardSuggestionsPane refreshKey={1} projectName={projectName} onStart={onStart} />)
    await screen.findByText('flake in build')
    expect(screen.queryByText(/Dismissed/)).toBeNull()
  })

  // Review R2 (batch 96): the two reads are independent on purpose, and independence is only
  // proven when the dismissed read fails *after* the open list has landed — a same-tick failure
  // is overwritten by the later open write and discriminates nothing.
  it('a rejected dismissed read landing late leaves the open list standing', async () => {
    listDismissedSuggestions.mockImplementation(
      () =>
        new Promise<StewardListDismissedSuggestionsResult>((_resolve, reject) => {
          setTimeout(() => reject(new Error('channel closed')), 30)
        })
    )
    const onReadFailed = vi.fn()
    render(
      <StewardSuggestionsPane
        refreshKey={1}
        projectName={projectName}
        onStart={onStart}
        onReadFailed={onReadFailed}
      />
    )
    expect(await screen.findByText('flake in build')).toBeTruthy()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(screen.queryByText('flake in build')).toBeTruthy()
    expect(screen.queryByText(/Dismissed/)).toBeNull()
    expect(onReadFailed).not.toHaveBeenCalled()
  })

  it('an error-result dismissed read landing late leaves the open list standing', async () => {
    listDismissedSuggestions.mockImplementation(
      () =>
        new Promise<StewardListDismissedSuggestionsResult>((resolve) => {
          setTimeout(() => resolve({ error: { code: 'steward_ledger_unreadable' } }), 30)
        })
    )
    const onReadFailed = vi.fn()
    render(
      <StewardSuggestionsPane
        refreshKey={1}
        projectName={projectName}
        onStart={onStart}
        onReadFailed={onReadFailed}
      />
    )
    expect(await screen.findByText('flake in build')).toBeTruthy()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(screen.queryByText('flake in build')).toBeTruthy()
    expect(screen.queryByText(/Dismissed/)).toBeNull()
    expect(onReadFailed).not.toHaveBeenCalled()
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

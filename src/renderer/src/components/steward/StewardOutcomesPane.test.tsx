// @vitest-environment happy-dom

/**
 * 成果段's pane: what it asks the main process for, and what it does when the answer is not a list.
 *
 * The two things worth pinning here are the ones the section's honesty depends on: a failed read
 * must not render as "nothing produced" without telling anyone, and an empty ledger must render
 * nothing at all rather than an empty card.
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StewardListOutcomeRowsResult } from '../../../../shared/steward-view-types'
import { StewardOutcomesPane } from './StewardOutcomesPane'

type ListOutcomeRows = () => Promise<StewardListOutcomeRowsResult>

const listOutcomeRows = vi.fn<ListOutcomeRows>()

beforeEach(() => {
  listOutcomeRows.mockReset()
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    steward: { listOutcomeRows }
  }
})

afterEach(() => {
  cleanup()
})

const name = (id: string): string => id

describe('StewardOutcomesPane', () => {
  it('renders nothing while the ledger has produced nothing', async () => {
    listOutcomeRows.mockResolvedValue({ rows: [] })
    const { container } = render(<StewardOutcomesPane refreshKey={1} projectName={name} />)
    await waitFor(() => expect(listOutcomeRows).toHaveBeenCalledTimes(1))
    expect(container.firstChild).toBeNull()
  })

  it('renders the rows the main process returned', async () => {
    listOutcomeRows.mockResolvedValue({
      rows: [
        {
          projectId: 'p',
          taskId: 't',
          title: '把登录页改成两步验证',
          state: 'accepted',
          attempt: 1,
          evidence: { commands: 1, filesChanged: 1, insertions: 1, deletions: 0 },
          branch: null,
          prUrl: null
        }
      ]
    })
    render(<StewardOutcomesPane refreshKey={1} projectName={name} />)
    expect(await screen.findByText('把登录页改成两步验证')).toBeTruthy()
    expect(screen.getByText('Accepted')).toBeTruthy()
  })

  it('a failed read says so and renders nothing rather than an empty outcome', async () => {
    listOutcomeRows.mockResolvedValue({ error: { code: 'steward_ledger_unreadable' } })
    const onReadFailed = vi.fn()
    const { container } = render(
      <StewardOutcomesPane refreshKey={1} projectName={name} onReadFailed={onReadFailed} />
    )
    await waitFor(() => expect(onReadFailed).toHaveBeenCalledTimes(1))
    expect(container.firstChild).toBeNull()
  })

  it('a rejected promise is treated like a refusal, not like success', async () => {
    listOutcomeRows.mockRejectedValue(new Error('ipc down'))
    const onReadFailed = vi.fn()
    render(<StewardOutcomesPane refreshKey={1} projectName={name} onReadFailed={onReadFailed} />)
    await waitFor(() => expect(onReadFailed).toHaveBeenCalledTimes(1))
  })

  it('re-reads when the refresh key changes', async () => {
    listOutcomeRows.mockResolvedValue({ rows: [] })
    const { rerender } = render(<StewardOutcomesPane refreshKey={1} projectName={name} />)
    await waitFor(() => expect(listOutcomeRows).toHaveBeenCalledTimes(1))
    rerender(<StewardOutcomesPane refreshKey={2} projectName={name} />)
    await waitFor(() => expect(listOutcomeRows).toHaveBeenCalledTimes(2))
  })
})

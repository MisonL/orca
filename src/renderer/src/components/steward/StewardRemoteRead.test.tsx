// @vitest-environment happy-dom

/**
 * The viewer's read (M4 §6.4): orcad's rows render, an unreachable host renders nothing and reports
 * itself, and the component never reads this process's own ledger.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StewardRemoteOutcome } from '../../../../shared/steward-remote-types'
import { StewardRemoteRead, type StewardRemoteOutcomesList } from './StewardRemoteRead'

afterEach(() => {
  cleanup()
})

function row(overrides: Partial<StewardRemoteOutcome> = {}): StewardRemoteOutcome {
  return {
    ref: 'task-1',
    projectRef: `ref-${'a'.repeat(30)}`,
    kind: 'task',
    state: 'accepted',
    label: '已验收',
    at: 1,
    ...overrides
  }
}

describe('StewardRemoteRead', () => {
  it('renders the rows orcad answered with, in this window’s wording', async () => {
    const read = async (): Promise<StewardRemoteOutcomesList> => ({
      reachable: true,
      rows: [row(), row({ ref: 'card-2', kind: 'card', label: '待答卡片', state: 'pending' })]
    })
    render(<StewardRemoteRead environmentId="env-1" refreshKey={1} read={read} />)
    // The wire label is the host's copy — placeholder Chinese here. The client words the states it
    // knows itself, so a Chinese host cannot leak its strings into an English window.
    expect(await screen.findByText('Accepted')).toBeTruthy()
    expect(screen.getByText('Waiting for your answer')).toBeTruthy()
    expect(screen.queryByText('已验收')).toBeNull()
    expect(screen.queryByText('待答卡片')).toBeNull()
  })

  it('falls back to the host’s label for a state this build cannot name', async () => {
    // A host newer than this client may send a state this build has no wording for; the wire label
    // keeps it readable instead of dropping the row or rendering an empty string.
    const read = async (): Promise<StewardRemoteOutcomesList> => ({
      reachable: true,
      rows: [row({ state: 'mystery-state', label: 'Wire only' })]
    })
    render(<StewardRemoteRead environmentId="env-1" refreshKey={1} read={read} />)
    expect(await screen.findByText('Wire only')).toBeTruthy()
  })

  it('renders nothing and reports the failure when orcad is unreachable', async () => {
    const onUnreachable = vi.fn()
    const read = async (): Promise<StewardRemoteOutcomesList> => ({ reachable: false, rows: [] })
    const { container } = render(
      <StewardRemoteRead
        environmentId="env-1"
        refreshKey={1}
        read={read}
        onUnreachable={onUnreachable}
      />
    )
    // Mutation: render an empty section on `reachable: false` → the container is not null and the
    // failure looks like "nothing produced".
    await waitFor(() => expect(onUnreachable).toHaveBeenCalled())
    expect(container.firstChild).toBeNull()
  })

  it('routes its default read through the preload remote channel', async () => {
    const remoteRead = vi.fn(async () => ({
      reachable: true as const,
      result: { ledgerMaxUpdatedAt: 3, rows: [row()] }
    }))
    ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
      steward: { remoteRead }
    }
    render(<StewardRemoteRead environmentId="env-1" refreshKey={1} />)
    // Mutation: call `listOutcomeRows` (the local ledger) instead → orcad is never asked and this
    // assertion fails.
    await waitFor(() =>
      expect(remoteRead).toHaveBeenCalledWith({
        environmentId: 'env-1',
        method: 'steward.read.outcomes'
      })
    )
  })
})

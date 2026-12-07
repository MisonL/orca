// @vitest-environment happy-dom

/**
 * The remote read pipeline (§6.4) as a unit: a window this build cannot parse is a failure, not a
 * half-fresh merge — and that refusal (like a refused read) must keep the previous window behind
 * its alert instead of blanking the pane.
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRemoteSteward } from './use-remote-steward'

vi.mock('./steward-remote-changes', () => ({
  subscribeStewardChanges: async () => () => undefined
}))

type Answer =
  | { reachable: true; result: Record<string, unknown> }
  | { reachable: false; reason: string }

const summaryResult = {
  ledgerMaxUpdatedAt: 4,
  projects: 1,
  openRuns: 0,
  pendingDecisions: 0,
  pendingCards: 0,
  unpricedEndedRuns: 0,
  budgetBasis: null,
  globalPausedUntil: null
}

const projectRow = {
  projectRef: 'ref-cccccccccccccccccccccccccccccc',
  displayName: 'atlas',
  kind: 'git',
  permissionLevel: 'standard',
  autoPaused: false,
  createdAt: 2
}

function emptyWindow(): Answer {
  return { reachable: true, result: { ledgerMaxUpdatedAt: 4, rows: [] } }
}

describe('useRemoteSteward', () => {
  let answerFor: (method: string) => Answer = emptyWindow
  let remoteRead: ReturnType<typeof vi.fn>

  beforeEach(() => {
    remoteRead = vi.fn(async ({ method }: { method: string }) => answerFor(method))
    Object.assign(globalThis.window, { api: { steward: { remoteRead } } })
    answerFor = (method) => {
      if (method === 'steward.read.projects') {
        return { reachable: true, result: { ledgerMaxUpdatedAt: 4, rows: [projectRow] } }
      }
      if (method === 'steward.read.summary') {
        return { reachable: true, result: summaryResult }
      }
      return emptyWindow()
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('keeps the previous window behind an unreadable answer, and words it as one', async () => {
    const { result } = renderHook(() => useRemoteSteward('env-1'))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.failure).toBeNull()
    expect(result.current.snapshot.projects).toHaveLength(1)
    // A host that violates §6.4's no-path-shaped-strings rule (or mangles any other field) makes
    // the whole window unreadable, not a window minus the bad row.
    answerFor = (method) => {
      if (method === 'steward.read.projects') {
        return {
          reachable: true,
          result: {
            ledgerMaxUpdatedAt: 5,
            rows: [{ ...projectRow, displayName: '/Users/secret/atlas' }]
          }
        }
      }
      if (method === 'steward.read.summary') {
        return { reachable: true, result: summaryResult }
      }
      return emptyWindow()
    }
    await act(async () => {
      result.current.reload()
    })
    // Mutation: filter the bad row out and merge the readable half → failure stays null, and the
    // stale atlas row keeps rendering as if the host had just confirmed it.
    await waitFor(() => expect(result.current.failure).toBe('invalid-response'))
    expect(result.current.snapshot.projects).toHaveLength(1)
    expect(result.current.snapshot.projects[0]?.displayName).toBe('atlas')
  })

  it('reports a refused read by its reason and never blanks the window it already showed', async () => {
    const { result } = renderHook(() => useRemoteSteward('env-1'))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.snapshot.projects).toHaveLength(1)
    answerFor = (method) =>
      method === 'steward.read.projects'
        ? { reachable: false, reason: 'forbidden' }
        : method === 'steward.read.summary'
          ? { reachable: true, result: summaryResult }
          : emptyWindow()
    await act(async () => {
      result.current.reload()
    })
    // Mutation: publish the three reads that answered and drop the refused one → the window looks
    // half-fresh with no alert at all.
    await waitFor(() => expect(result.current.failure).toBe('forbidden'))
    expect(result.current.snapshot.projects).toHaveLength(1)
  })
})

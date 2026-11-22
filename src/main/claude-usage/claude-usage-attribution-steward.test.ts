/**
 * The by-session attribution's two steward-only modes (M4 §9): identity is the run's own provider
 * session, never a worktree/time guess, and a reading taken at exit starts its scan after anything
 * already in flight.
 */
import { describe, expect, it, vi } from 'vitest'
import type {
  ClaudeUsageLocationBreakdown,
  ClaudeUsagePersistedState,
  ClaudeUsageSession
} from './types'
import { resolveAutomationRunUsage } from './claude-usage-automation-attribution'

function location(worktreeId: string): ClaudeUsageLocationBreakdown {
  return {
    locationKey: worktreeId,
    projectLabel: 'p',
    repoId: null,
    worktreeId,
    turnCount: 1,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0
  }
}

function session(over: Partial<ClaudeUsageSession> & { sessionId: string }): ClaudeUsageSession {
  return {
    firstTimestamp: new Date(1000).toISOString(),
    lastTimestamp: new Date(4000).toISOString(),
    model: 'claude-sonnet-4-5',
    lastCwd: '/repo',
    lastGitBranch: null,
    primaryWorktreeId: null,
    primaryRepoId: null,
    turnCount: 1,
    totalInputTokens: 10,
    totalOutputTokens: 5,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalCacheWrite1hTokens: 0,
    locationBreakdown: [location('wt-task')],
    ...over
  }
}

function state(sessions: ClaudeUsageSession[]): ClaudeUsagePersistedState {
  return {
    schemaVersion: 1,
    worktreeFingerprint: null,
    processedFiles: [],
    sessions,
    dailyAggregates: [],
    scanState: {
      enabled: true,
      lastScanStartedAt: null,
      lastScanCompletedAt: null,
      lastScanError: null
    }
  }
}

function access(
  sessions: ClaudeUsageSession[],
  options: { isScanning?: () => boolean; joinScan?: () => Promise<void> } = {}
) {
  const refresh = vi.fn(async (_force: boolean) => ({ lastScanError: null }))
  const joinScan = vi.fn(options.joinScan ?? (async () => {}))
  return {
    refresh,
    joinScan,
    access: {
      getState: () => state(sessions),
      refresh,
      isScanning: options.isScanning ?? (() => false),
      joinScan
    }
  }
}

const window = { startedAt: 500, completedAt: 5000 }

describe('resolveAutomationRunUsage steward modes', () => {
  it('answers only for the run’s own session, even when a sibling matches the project window', async () => {
    // The sibling sits under the project worktree the run row names; a window match would pick it.
    const own = session({ sessionId: 'ps-1' })
    const sibling = session({ sessionId: 'other', locationBreakdown: [location('wt-1')] })
    const fake = access([own, sibling])

    // Mutation: drop `providerSessionOnly` → both match, the answer is ambiguous, and the desktop
    // silently forfeits a bill it could have attributed.
    const result = await resolveAutomationRunUsage(
      { worktreeId: 'wt-1', terminalSessionId: 'ps-1', ...window, providerSessionOnly: true },
      fake.access
    )

    expect(result.status).toBe('known')
    expect(result.providerSessionId).toBe('ps-1')
  })

  it('never falls through to the window under the strict flag without an id', async () => {
    // providerSessionOnly forbids guessing: with no id to be strict about, a sibling that matches
    // the project window still must not answer.
    const sibling = session({ sessionId: 'other', locationBreakdown: [location('wt-1')] })
    const fake = access([sibling])
    const result = await resolveAutomationRunUsage(
      {
        worktreeId: 'wt-1',
        terminalSessionId: null,
        ...window,
        providerSessionOnly: true
      },
      fake.access
    )
    expect(result.status).toBe('unavailable')
  })

  it('answers nothing for a missing session, even when a sibling matches the window', async () => {
    const sibling = session({ sessionId: 'other', locationBreakdown: [location('wt-1')] })
    const fake = access([sibling])

    // Mutation: let the window branch stay live under the strict mode → another run’s bill is charged.
    const result = await resolveAutomationRunUsage(
      { worktreeId: 'wt-1', terminalSessionId: 'missing', ...window, providerSessionOnly: true },
      fake.access
    )

    expect(result.status).toBe('unavailable')
    expect(result.unavailableReason).toBe('no_matching_session')
  })

  it('waits for the scan in flight, then starts its own, when the reading is taken at exit', async () => {
    const order: string[] = []
    let releaseJoin: () => void = () => {}
    const joining = new Promise<void>((resolve) => {
      releaseJoin = resolve
    })
    const fake = access([session({ sessionId: 'ps-1' })], {
      joinScan: async () => {
        order.push('join')
        await joining
      },
      isScanning: () => true
    })
    fake.refresh.mockImplementation(async (force: boolean) => {
      order.push(`refresh:${force ? 'forced' : 'plain'}`)
      return { lastScanError: null }
    })

    const resolving = resolveAutomationRunUsage(
      {
        worktreeId: 'wt-1',
        terminalSessionId: 'ps-1',
        ...window,
        providerSessionOnly: true,
        fresh: true
      },
      fake.access
    )

    // The wait is still in progress: no refresh has been asked for yet, so the scan that started
    // before the process ended has not been joined out of the way.
    await vi.waitFor(() => expect(order).toEqual(['join']))
    releaseJoin()
    await resolving

    // Mutation: drop the join (or refresh(false) instead of joinScan) -> the first entry is the
    // refresh itself, and the forced scan joins the pre-exit one and its partial reading sticks.
    expect(order).toEqual(['join', 'refresh:forced'])
  })
})

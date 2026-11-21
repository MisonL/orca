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

function access(sessions: ClaudeUsageSession[], isScanning: () => boolean = () => false) {
  const refresh = vi.fn(async (_force: boolean) => ({ lastScanError: null }))
  return {
    refresh,
    access: {
      getState: () => state(sessions),
      refresh,
      isScanning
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

  it('waits out an in-flight scan before forcing a fresh one when the reading is taken at exit', async () => {
    let scanning = true
    const fake = access([session({ sessionId: 'ps-1' })], () => scanning)
    fake.refresh.mockImplementation(async () => {
      scanning = false
      return { lastScanError: null }
    })

    await resolveAutomationRunUsage(
      {
        worktreeId: 'wt-1',
        terminalSessionId: 'ps-1',
        ...window,
        providerSessionOnly: true,
        fresh: true
      },
      fake.access
    )

    // Mutation: a single forced refresh joins the scan that started before the process ended, and its
    // partial token count becomes the run’s permanent bill.
    expect(fake.refresh.mock.calls.map(([force]) => force)).toEqual([false, true])
  })
})

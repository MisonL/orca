/**
 * The desktop's usage lookup (M4 §9): the run's own provider session is the only identity that may
 * answer, what is answered without any scan, and the store being read on every call because startup
 * constructs it.
 */
import { describe, expect, it, vi } from 'vitest'
import type { StewardRunSummary } from '../ledger/types'
import type { AgentRunUsage } from './run-cost-from-usage'
import { createRunUsageLookup, type UsageStore } from './run-usage-lookup'

const answer: AgentRunUsage = {
  status: 'known',
  provider: 'claude',
  inputTokens: 1,
  outputTokens: 2,
  estimatedCostUsd: 0.5
}

/** The run as the exit notifier hands it over: the summary, not the bare row. */
function run(over: Partial<StewardRunSummary> = {}): StewardRunSummary {
  return {
    id: 'run-1',
    agent: 'claude',
    worktreeId: 'wt-1',
    providerSessionId: 'ps-1',
    startedAt: 1000,
    ...over
  } as StewardRunSummary
}

function usageStore(result: AgentRunUsage = answer): {
  store: UsageStore
  calls: ReturnType<typeof vi.fn>
} {
  const calls = vi.fn(async () => result)
  return { store: { getAutomationRunUsage: calls }, calls }
}

describe('createRunUsageLookup', () => {
  it('asks for the run’s own session and nothing wider', async () => {
    const claude = usageStore()
    const lookup = createRunUsageLookup(
      () => ({ claude: claude.store }),
      () => 5000
    )

    await expect(lookup(run())).resolves.toEqual(answer)
    expect(claude.calls).toHaveBeenCalledWith({
      worktreeId: 'wt-1',
      terminalSessionId: 'ps-1',
      startedAt: 1000,
      completedAt: 5000,
      // The task workspace is not the project worktree: a window match would guess.
      providerSessionOnly: true,
      // Read at exit: a scan joined from before the process ended may lack its final turns.
      fresh: true
    })
  })

  it('answers null for a run whose provider session was never bound, without scanning', async () => {
    const claude = usageStore()
    const lookup = createRunUsageLookup(() => ({ claude: claude.store }))

    await expect(lookup(run({ providerSessionId: null }))).resolves.toBeNull()
    expect(claude.calls).not.toHaveBeenCalled()
  })

  it('answers null for a run with no worktree, which no session can be attributed to', async () => {
    const claude = usageStore()
    const lookup = createRunUsageLookup(() => ({ claude: claude.store }))

    await expect(lookup(run({ worktreeId: '' }))).resolves.toBeNull()
    expect(claude.calls).not.toHaveBeenCalled()
  })

  it('answers null when this host holds no usage store', async () => {
    const lookup = createRunUsageLookup(() => ({ claude: null }))

    await expect(lookup(run())).resolves.toBeNull()
  })

  it('reads the store on every call, so a lookup built before startup still prices runs', async () => {
    // Mutation: capture the store at construction → a lookup created before the desktop built it
    // answers nothing for the life of the process, and every run settles at its estimate.
    const holder: { claude: UsageStore | null } = { claude: null }
    const claude = usageStore()
    const lookup = createRunUsageLookup(() => ({ claude: holder.claude }))

    await expect(lookup(run())).resolves.toBeNull()
    holder.claude = claude.store
    await expect(lookup(run())).resolves.toEqual(answer)
  })
})

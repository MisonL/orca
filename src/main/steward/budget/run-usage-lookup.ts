import type { AutomationUsageLookupInput } from '../../claude-usage/claude-usage-automation-attribution'
import type { AgentRunUsage, RunUsageLookup } from './run-cost-from-usage'

/**
 * The usage store the desktop main process holds (M4 §9). It is the only host whose transcript
 * scanner can price a run: `orcad` does not construct one, which is the design's stated fallback —
 * the daemon form counts runs instead of dollars.
 *
 * Claude only: `steward_runs.agent` is pinned to `'claude'` in this build, so a Codex reading has no
 * run it could ever be attributed to.
 */
export type UsageStore = {
  getAutomationRunUsage(input: AutomationUsageLookupInput): Promise<AgentRunUsage>
}

/**
 * Build the lookup the router calls at run end. The store is read afresh on each call: the desktop
 * constructs it during startup, and a lookup built before it existed must not stay blind for the
 * life of the process.
 *
 * A run with no worktree is "we cannot price this one" — answered before any scan, so an unpriced
 * run never waits on a transcript refresh.
 *
 * `terminalSessionId` is deliberately null: steward runs record a PTY id, not the provider's own
 * session id, and the automation attribution matches on the worktree and time window instead.
 */
export function createRunUsageLookup(
  stores: () => { claude: UsageStore | null },
  now: () => number = Date.now
): RunUsageLookup {
  return async (run) => {
    if (run.worktreeId === '') {
      return null
    }
    const store = stores().claude
    if (store === null) {
      return null
    }
    return await store.getAutomationRunUsage({
      worktreeId: run.worktreeId,
      terminalSessionId: null,
      startedAt: run.startedAt,
      completedAt: now()
    })
  }
}

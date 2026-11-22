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
 * Build the lookup the router calls at run end. The attribution is the run's own provider session and
 * nothing else (design §9: `steward_runs.providerSessionId`): the worktree/time window belongs to
 * automations, where both ends of the match are known. A steward task runs in its own workspace while
 * the run row names the project's worktree, so a window match would miss the task's session and could
 * charge a sibling session under the project instead. A run whose session was never bound (no hook
 * ever named it) is therefore "we cannot price this one" — the reservation settles at its estimate,
 * §9's stated fallback. The estimate is a claim, not a ceiling: if the run cost more, the day is
 * under-recorded, and the briefing names the run so the gap is visible rather than silent.
 *
 * The store is read afresh on each call: the desktop constructs it during startup, and a lookup built
 * before it existed must not stay blind for the life of the process.
 */
export function createRunUsageLookup(
  stores: () => { claude: UsageStore | null },
  now: () => number = Date.now
): RunUsageLookup {
  return async (run) => {
    if (run.worktreeId === '' || run.providerSessionId === null) {
      return null
    }
    const store = stores().claude
    if (store === null) {
      return null
    }
    return await store.getAutomationRunUsage({
      worktreeId: run.worktreeId,
      terminalSessionId: run.providerSessionId,
      startedAt: run.startedAt,
      completedAt: now(),
      // §9: exact identity only, and a scan that starts after this call — see the input's doc.
      providerSessionOnly: true,
      fresh: true
    })
  }
}

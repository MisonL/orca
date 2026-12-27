import type { StewardRunSummary } from '../ledger/types'
import type { RunCostInput } from '../ledger/store-run-costs'
import type { AutomationRunUsageUnavailableReason } from '../../../shared/automations-types'

/**
 * What an agent's usage store answers about one terminal session, as the cost writer reads it
 * (M4 §9). A structural subset of the automation usage report — only the facts a `steward_run_costs`
 * row needs — so either provider's answer can be handed over without importing its type tree.
 */
export type AgentRunUsage = {
  status: 'known' | 'unavailable'
  provider: string | null
  inputTokens: number | null
  outputTokens: number | null
  estimatedCostUsd: number | null
  /**
   * Which gate said no, when the answer is `unavailable` (Q-M5-9, 12-27). Absent or null means the
   * host's answer did not name one — the cost writer then records a reason of its own rather than
   * inventing a gate. The Claude path in this build names `usage_not_enabled`, `scan_failed`,
   * `no_matching_session`, `ambiguous_session`; the union is the usage report's own, so a new gate
   * reaches the marker without a change here.
   */
  unavailableReason?: AutomationRunUsageUnavailableReason | null
}

/** Where a host resolves one ended run's usage; absent means this host cannot price runs. */
export type RunUsageLookup = (run: StewardRunSummary) => Promise<AgentRunUsage | null>

/**
 * The cost row an attributed usage reading produces, or null when nothing was attributed.
 *
 * Only a `known` reading that names a provider is a recording. An unavailable one is "we do not
 * know", and writing it as a zero-dollar row would settle the run's reservation at zero — charging
 * the day nothing for spending that really happened. Leaving the row out keeps settlement at the
 * reserved estimate, which §9 also makes visible in the briefing: an estimate, not a promise that
 * the run stayed under it.
 *
 * The source is `session`: the figure comes from the provider's own by-session usage, not from
 * telemetry token counts. A session whose model has no price still records its tokens with a null
 * dollar figure; settlement then keeps the reserved estimate, and a reader can still see the usage.
 */
export function runCostOfUsage(
  runId: string,
  usage: AgentRunUsage,
  at: number
): RunCostInput | null {
  if (usage.status !== 'known' || usage.provider === null) {
    return null
  }
  return {
    runId,
    provider: usage.provider,
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    estimatedUsd: usage.estimatedCostUsd,
    source: 'session',
    at
  }
}

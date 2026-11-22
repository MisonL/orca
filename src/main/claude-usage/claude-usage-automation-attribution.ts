import type { AutomationRunUsage } from '../../shared/automations-types'
import type { ClaudeUsagePersistedState } from './types'
import { estimateCostUsd } from './claude-model-pricing'
import { addBillableTokens, NO_TOKENS, type ClaudeBillableTokens } from './claude-billable-tokens'
import { shouldForceAutomationUsageScan } from '../usage/automation-usage-scan-forcing'

const AUTOMATION_ATTRIBUTION_WINDOW_MS = 5 * 60_000

export type AutomationUsageLookupInput = {
  worktreeId: string | null
  terminalSessionId: string | null
  startedAt: number | null
  completedAt: number | null
  /**
   * Steward (§9): with a session id, only that session may answer. The worktree/time window is how
   * automations attribute; for a steward run it would guess, because the task workspace is not the
   * project worktree the run row names, and a sibling session in the window would be misattributed.
   */
  providerSessionOnly?: boolean
  /**
   * Steward (§9): start the scan after any scan already in flight, so a reading taken at exit
   * includes the content written just before the process ended, instead of joining a scan that
   * may have read the transcript before its final turns were flushed.
   */
  fresh?: boolean
}

type ClaudeUsageStateAccess = {
  getState: () => ClaudeUsagePersistedState
  refresh: (force: boolean) => Promise<{ lastScanError: string | null }>
  isScanning: () => boolean
  /** Resolves once the scan in flight, if any, has finished — without starting one. */
  joinScan: () => Promise<void>
}

export async function resolveAutomationRunUsage(
  input: AutomationUsageLookupInput,
  access: ClaudeUsageStateAccess
): Promise<AutomationRunUsage> {
  const collectedAt = Date.now()
  const unavailable = (
    unavailableReason: AutomationRunUsage['unavailableReason'],
    unavailableMessage: string
  ): AutomationRunUsage => ({
    status: 'unavailable',
    provider: 'claude',
    model: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningOutputTokens: null,
    totalTokens: null,
    estimatedCostUsd: null,
    estimatedCostSource: null,
    providerSessionId: null,
    attribution: null,
    collectedAt,
    unavailableReason,
    unavailableMessage
  })

  if (!access.getState().scanState.enabled) {
    return unavailable('usage_not_enabled', 'Claude usage tracking is not enabled.')
  }
  if (!input.worktreeId || !input.startedAt || !input.completedAt) {
    return unavailable('no_matching_session', 'Run session metadata is incomplete.')
  }

  if (input.fresh === true) {
    // The scan in flight may have read the transcript before the process we price wrote its last
    // turns; wait it out, then force a scan that starts after this call.
    await access.joinScan()
  }
  const scanState = await access.refresh(
    input.fresh === true ||
      shouldForceAutomationUsageScan(
        access.getState().scanState,
        input.completedAt,
        access.isScanning()
      )
  )
  if (scanState.lastScanError) {
    return unavailable('scan_failed', scanState.lastScanError)
  }

  const windowStart = input.startedAt - AUTOMATION_ATTRIBUTION_WINDOW_MS
  const windowEnd = input.completedAt + AUTOMATION_ATTRIBUTION_WINDOW_MS
  const candidates = access.getState().sessions.filter((session) => {
    if (input.providerSessionOnly === true) {
      // Strict mode never falls through to the window: without an id there is nothing to be
      // strict about, and a window match under this flag is exactly the misattribution it forbids.
      return input.terminalSessionId !== null && session.sessionId === input.terminalSessionId
    }
    const first = new Date(session.firstTimestamp).getTime()
    const last = new Date(session.lastTimestamp).getTime()
    if (!Number.isFinite(first) || !Number.isFinite(last)) {
      return false
    }
    if (session.sessionId === input.terminalSessionId) {
      return true
    }
    if (first < windowStart || first > windowEnd || last > windowEnd) {
      return false
    }
    return session.locationBreakdown.some((entry) => entry.worktreeId === input.worktreeId)
  })

  if (candidates.length === 0) {
    return unavailable('no_matching_session', 'No Claude usage session matched this run.')
  }
  if (candidates.length > 1) {
    return unavailable(
      'ambiguous_session',
      'Multiple Claude usage sessions matched this run window.'
    )
  }

  const session = candidates[0]
  const scopedLocations = session.locationBreakdown.filter(
    (entry) => entry.worktreeId === input.worktreeId
  )
  const locations = scopedLocations.length > 0 ? scopedLocations : session.locationBreakdown
  const totals = locations.reduce<ClaudeBillableTokens>(addBillableTokens, NO_TOKENS)
  const estimatedCostUsd = estimateCostUsd(session.model, totals)

  return {
    status: 'known',
    provider: 'claude',
    model: session.model,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    reasoningOutputTokens: null,
    totalTokens:
      totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens,
    estimatedCostUsd,
    estimatedCostSource: estimatedCostUsd === null ? null : 'api_equivalent',
    providerSessionId: session.sessionId,
    // Terminal tab IDs differ from provider session IDs, so use a unique worktree/time match.
    attribution: 'provider_session_time_window',
    collectedAt,
    unavailableReason: null,
    unavailableMessage: null
  }
}

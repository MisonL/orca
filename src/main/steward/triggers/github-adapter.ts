/**
 * The GitHub adapter (M4 §5.2): poll three things, dedupe by the platform's own identities, and put
 * every event through the same admission gate as a schedule — nothing here dispatches on its own.
 *
 * Polling, not webhooks, by design: the app has no public receiving end. The poll is a *background*
 * entry in the PR refresh budget (§5.2), and the same rate-limit breaker every `gh` call already
 * passes through refuses the call instead of fighting a limit.
 *
 * What the poll reads, per watched repository:
 *   - issues assigned to the account and issues that mention it (`gh issue list`, `gh search issues`);
 *     both land on the issue object, so the two lists dedupe against each other (§5.1).
 *   - failures of the default branch (`gh run list --status failure`); a run is an event about its
 *     branch, distinct by run attempt.
 * The design also names review comments on a steward-opened PR as a third class; M4 opens no PRs
 * (§7: the branch is the deliverable), so there is no steward PR to watch yet — that class arrives
 * with PR linkage, not before.
 */
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { StewardGithubSettings } from '../../../shared/steward-settings-types'
import type { LedgerStore } from '../ledger/store'
import type { AvailablePrerequisites } from './trigger-model'
import { deliverEvent, planWatches, type PlannedWatch } from './github-adapter-deliver'
import { issueEventsFrom, runEventsFrom, type GithubPolledEvent } from './github-adapter-parse'

const MINUTE_MS = 60_000
const DEFAULT_POLL_MINUTES = 5
const DEFAULT_SCAN_INTERVAL_MS = MINUTE_MS

/** Runs one `gh` invocation; the hosts pass the shared runner, tests their own. */
export type GhRunner = (args: readonly string[]) => Promise<{ stdout: string }>

/**
 * What a host hands the router for the poll (M4 §5.2): where the settings live, how `gh` runs, and
 * the shared PR-refresh budget the poll must queue behind. A host without the budget fields still
 * polls — the cadence alone is a budget — but the shipped hosts pass it, because sharing is what
 * keeps the poll and the PR refresh from together tripping the rate limit.
 */
export type GithubPollHost = {
  settings: () => StewardGithubSettings | null | undefined
  runGh: GhRunner
  budgetDelayMs?: () => number
  notePollStart?: () => void
}

export type GithubScanInput = {
  store: LedgerStore
  /** The profile's block, read on every pass: enabling or disabling lands without a restart. */
  settings: () => StewardGithubSettings | null | undefined
  runGh: GhRunner
  capabilities: () => AvailablePrerequisites
  submit: (trigger: RouterTrigger) => void
  now: () => number
  /** A dark wake starts nothing (§8.1): the poll touches the network and may start work after it. */
  settled?: () => boolean
  /**
   * §5.2: the poll shares the PR refresh's background budget. A positive delay means the budget has
   * no room now; the next tick asks again instead of bypassing it.
   */
  budgetDelayMs?: () => number
  /** Called once the pass actually reaches the network, so the budget sees this entry too. */
  notePollStart?: () => void
  /** The scan timer's period; the cadence a person configures is `pollMinutes`. */
  intervalMs?: number
}

export type GithubPassSummary = {
  polled: string[]
  recorded: string[]
  blocked: string[]
  failed: string[]
  deferred: boolean
}

/**
 * One pass over every watched repository. Never throws for a `gh` failure: a poll that could not
 * answer is retried next period, and the events of the repositories that did answer are still
 * recorded — one broken repository must not silence the rest.
 */
export async function runGithubPass(
  input: GithubScanInput,
  now: number
): Promise<GithubPassSummary> {
  const summary: GithubPassSummary = {
    polled: [],
    recorded: [],
    blocked: [],
    failed: [],
    deferred: false
  }
  const settings = input.settings()
  if (settings?.enabled !== true) {
    return summary
  }
  if (input.settled?.() === false) {
    return summary
  }
  if ((input.budgetDelayMs?.() ?? 0) > 0) {
    summary.deferred = true
    return summary
  }
  const plan = planWatches(input, settings)
  if (plan.length === 0) {
    return summary
  }
  input.notePollStart?.()
  const known = new Set(input.store.listProjects().map((project) => project.id))
  for (const watch of plan) {
    const events = await pollWatch(input, watch, summary)
    summary.polled.push(watch.ref)
    // Within one pass the same delivery can arrive from both issue lists; across passes the ledger's
    // unique `externalId` is the dedupe. Here it is only the in-flight batch that could double up.
    const seen = new Set<string>()
    for (const event of events) {
      if (seen.has(event.externalId)) {
        continue
      }
      seen.add(event.externalId)
      if (!passesLabelFilter(watch, event)) {
        // Selection, not admission: the watch said which issues are its events, so a label miss is
        // never recorded — unlike an author miss, which the gate records as not-authorized.
        continue
      }
      const fate = deliverEvent(input, watch, known.has(watch.projectId), event, now)
      if (fate === 'recorded') {
        summary.recorded.push(event.externalId)
      } else if (fate === 'blocked') {
        summary.blocked.push(event.externalId)
      }
    }
  }
  return summary
}

async function pollWatch(
  input: GithubScanInput,
  watch: PlannedWatch,
  summary: GithubPassSummary
): Promise<GithubPolledEvent[]> {
  const events: GithubPolledEvent[] = []
  // Each query keeps its own failure: a refused CI lookup must not discard the issue poll's answers.
  try {
    const assigned = await input.runGh([
      'issue',
      'list',
      '--repo',
      watch.ref,
      '--assignee',
      '@me',
      '--state',
      'open',
      '--limit',
      '50',
      '--json',
      'number,title,updatedAt,labels,author'
    ])
    events.push(...issueEventsFrom(assigned.stdout, watch.repo, 'assigned'))
    const mentioned = await input.runGh([
      'search',
      'issues',
      '--repo',
      watch.ref,
      '--mentions',
      '@me',
      '--limit',
      '50',
      '--json',
      'number,title,updatedAt,labels,author'
    ])
    events.push(...issueEventsFrom(mentioned.stdout, watch.repo, 'mention'))
  } catch (error) {
    summary.failed.push(watch.ref)
    console.error(`[steward] github issue poll failed for ${watch.ref}:`, error)
  }
  if (!watch.ci) {
    return events
  }
  try {
    const view = await input.runGh([
      'repo',
      'view',
      watch.ref,
      '--json',
      'defaultBranchRef',
      '--jq',
      '.defaultBranchRef.name'
    ])
    const branch = view.stdout.trim()
    if (branch === '') {
      return events
    }
    const failures = await input.runGh([
      'run',
      'list',
      '--repo',
      watch.ref,
      '--branch',
      branch,
      '--status',
      'failure',
      '--limit',
      '30',
      '--json',
      'databaseId,attempt,displayTitle,workflowName,updatedAt'
    ])
    events.push(...runEventsFrom(failures.stdout, watch.repo, branch))
  } catch (error) {
    summary.failed.push(watch.ref)
    console.error(`[steward] github CI poll failed for ${watch.ref}:`, error)
  }
  return events
}

/** Issue events must carry a watched label when the watch names any; CI events carry no labels. */
function passesLabelFilter(watch: PlannedWatch, event: GithubPolledEvent): boolean {
  // Run events are exempt by name, not by "anything that is not an issue": a future kind must opt
  // in to the label rule deliberately. Labels compare case-insensitively, matching GitHub's own
  // label identity (a repository cannot hold two labels differing only by case).
  if (watch.labels.length === 0 || event.origin.kind === 'run') {
    return true
  }
  return event.labels.some((label) => watch.labels.includes(label.toLowerCase()))
}

/** The configured cadence in whole minutes, never below one: `0` would mean "poll every tick". */
function pollMinutesOf(settings: StewardGithubSettings): number {
  const minutes = settings.pollMinutes
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 1) {
    return DEFAULT_POLL_MINUTES
  }
  return Math.floor(minutes)
}

/** Start the poll on its own timer; the returned function stops it. */
export function startGithubScan(input: GithubScanInput): () => void {
  let lastPollAt: number | null = null
  let inFlight = false
  const tick = (): void => {
    if (inFlight) {
      return
    }
    const settings = input.settings()
    if (settings?.enabled !== true) {
      return
    }
    const now = input.now()
    if (lastPollAt !== null && now - lastPollAt < pollMinutesOf(settings) * MINUTE_MS) {
      return
    }
    // Recorded before the await: a pass that takes longer than a tick must not start a second one,
    // and the next period counts from when this one started, not when it finished.
    lastPollAt = now
    inFlight = true
    void runGithubPass(input, now)
      .catch((error: unknown) => {
        console.error('[steward] github poll pass failed; the next period retries:', error)
      })
      .finally(() => {
        inFlight = false
      })
  }
  const handle = setInterval(tick, input.intervalMs ?? DEFAULT_SCAN_INTERVAL_MS)
  handle.unref()
  return () => clearInterval(handle)
}

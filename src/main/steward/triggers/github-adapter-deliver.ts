/**
 * What the GitHub poll does with what it read (M4 §5.1/§5.2): resolve the configured watches, record
 * every event with the admission gate's verdict, and hand an admitted delivery to the router.
 *
 * Split from the poller so each file stays one responsibility: `github-adapter.ts` asks `gh` and
 * turns answers into events; this file decides what the ledger and the router do with them.
 */
import { randomUUID } from 'node:crypto'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { StewardGithubSettings } from '../../../shared/steward-settings-types'
import { emitStewardChanged } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import { admitEvent } from './admission'
import type { AvailablePrerequisites, ExternalEventState } from './trigger-model'
import {
  githubRepoRefKey,
  parseGithubRepoRef,
  type GithubPolledEvent,
  type GithubRepoRef
} from './github-adapter-parse'

/** What delivering an event needs; the poller passes its own input's matching fields. */
export type DeliverInput = {
  store: LedgerStore
  capabilities: () => AvailablePrerequisites
  submit: (trigger: RouterTrigger) => void
  now: () => number
}

/** One watched repository, already resolved to the reference `gh` takes. */
export type PlannedWatch = {
  projectId: string
  repo: GithubRepoRef
  ref: string
  ci: boolean
  /** Normalized (trimmed, lowercased) issue-label selection; empty accepts every issue. */
  labels: string[]
  /** Normalized (trimmed, lowercased) author allow-list; empty accepts anyone. */
  actors: string[]
}

/** A string list out of an untrusted settings value: trimmed, deduped, optionally lowercased. */
function filterListOf(value: unknown, lower: boolean): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      continue
    }
    const normalized = lower ? item.trim().toLowerCase() : item.trim()
    if (normalized === '' || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/**
 * Who may drive the steward through this watch (§5.3 #1's allow-list, GitHub flavour): the issue's
 * author must be on the list, compared case-insensitively. Run events are exempt — their trust is
 * the default branch itself, and they carry no author at all. The exemption names `run` explicitly:
 * a future event kind (comment, review) must pass this check by default rather than be grandfathered
 * in by "everything that is not an issue".
 */
function senderAllowedOf(watch: PlannedWatch, event: GithubPolledEvent): boolean {
  if (watch.actors.length === 0 || event.origin.kind === 'run') {
    return true
  }
  return event.author !== null && watch.actors.includes(event.author.toLowerCase())
}

/** Record one event with the gate's verdict, and hand an admitted delivery to the router. */
export function deliverEvent(
  input: DeliverInput,
  watch: PlannedWatch,
  projectKnown: boolean,
  event: GithubPolledEvent,
  at: number
): 'recorded' | 'blocked' | 'replayed' {
  const projectId = watch.projectId
  const admitted = admitEvent({
    projectKnown,
    // The platform addressed this event to the account itself (assigned, mentioned): that answers
    // whether it was *meant for me*; a configured author list is the one narrowing on top of it.
    senderAllowed: senderAllowedOf(watch, event),
    chatEventsThisMinute: 0,
    messageBytes: null, // Q-M5-7: a source with no user text has no length to bound
    available: input.capabilities(),
    // Merging is the router's decision (its snapshot reads the origin claims); answering it here
    // would need a task id this pass does not look up.
    inFlightTaskId: null
  })
  const recorded = input.store.recordTrigger({
    id: randomUUID(),
    projectId,
    source: 'github',
    externalId: event.externalId,
    originKey: event.originKey,
    summary: event.summary,
    state: admitted.state,
    at
  })
  if (admitted.state.kind !== 'accepted') {
    // Report the refusal only when this poll recorded it. A re-adjudication of an event an earlier
    // poll already recorded — and possibly dispatched — must not claim "没有派发": the ledger row is
    // accepted, the work already ran, and the refusal only says the list was tightened afterwards.
    if (projectKnown && recorded.recorded) {
      reportBlocked(projectId, event, admitted.state, at, input.store)
    }
    return 'blocked'
  }
  if (!recorded.recorded) {
    // A delivery an earlier poll already recorded: re-dispatching it would start a second task.
    return 'replayed'
  }
  input.submit({
    kind: 'external',
    id: event.externalId,
    projectId,
    source: 'github',
    summary: event.summary,
    rawRef: { source: 'github', externalId: event.externalId },
    // Only a schedule names one; GitHub leaves the time to the drafted plan (C-M4-10).
    plannedAt: null,
    originKey: event.originKey
  })
  return 'recorded'
}

/** One card per project per reason: a gate that refuses every poll must not write a card every 5 minutes. */
function reportBlocked(
  projectId: string,
  event: GithubPolledEvent,
  state: ExternalEventState,
  at: number,
  store: LedgerStore
): void {
  const reason = state.kind === 'skipped' ? state.reason : state.kind
  const wrote = store.appendProjectEventOnce({
    projectId,
    kind: 'decision-pending',
    dedupeKey: `github-blocked:${projectId}:${reason}`,
    payload: JSON.stringify({
      detail:
        reason === 'prerequisite-missing'
          ? `GitHub 事件「${event.summary}」到了，但这一版管家还没有把全部安全前提接上，所以没有派发（原因：${reason}）。`
          : `GitHub 事件「${event.summary}」到了，但没有派发（原因：${reason}）。`
    }),
    at
  })
  if (wrote) {
    emitStewardChanged('decision', projectId)
  }
}

/** Whether an untrusted settings value is a list of strings (an absent key is checked separately). */
function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * The configured watches, resolved and deduped by repository. A repository named by two projects is
 * polled once and its events belong to the first: one event cannot be work for two projects, and
 * silently choosing the last would make the outcome depend on array order.
 */
export function planWatches(
  input: Pick<DeliverInput, 'store' | 'now'>,
  settings: StewardGithubSettings
): PlannedWatch[] {
  const configured = Array.isArray(settings.watches) ? settings.watches : []
  const plan: PlannedWatch[] = []
  const seen = new Set<string>()
  const unreported = new Set<string>()
  for (const watch of configured) {
    const projectId = typeof watch?.projectId === 'string' ? watch.projectId.trim() : ''
    const repo = typeof watch?.repo === 'string' ? parseGithubRepoRef(watch.repo) : null
    if (projectId === '' || repo === null) {
      if (projectId !== '' && !unreported.has(projectId)) {
        unreported.add(projectId)
        reportConfig(
          projectId,
          input,
          `repo=${JSON.stringify(watch?.repo ?? null)}。仓库应写成 host/owner/repo 或 owner/repo。`
        )
      }
      continue
    }
    // A malformed filter list must not soften into an empty one: an empty actors list admits
    // everyone, which is the opposite of what the (typo'd) allow-list meant. The watch is dropped
    // and reported instead, like an unparseable repo.
    const brokenField =
      watch?.labels !== undefined && !isStringList(watch.labels)
        ? 'labels'
        : watch?.actors !== undefined && !isStringList(watch.actors)
          ? 'actors'
          : null
    if (brokenField !== null) {
      if (!unreported.has(projectId)) {
        unreported.add(projectId)
        reportConfig(
          projectId,
          input,
          `repo=${JSON.stringify(watch?.repo ?? null)} 的 ${brokenField} 不是字符串数组。`
        )
      }
      continue
    }
    const ref = githubRepoRefKey(repo)
    if (seen.has(ref)) {
      continue
    }
    seen.add(ref)
    plan.push({
      projectId,
      repo,
      ref,
      ci: watch?.ci !== false,
      labels: filterListOf(watch?.labels, true),
      actors: filterListOf(watch?.actors, true)
    })
  }
  return plan
}

/** Tell a person their watch cannot run — once per project, however many passes notice it. */
function reportConfig(
  projectId: string,
  input: Pick<DeliverInput, 'store' | 'now'>,
  problem: string
): void {
  const wrote = input.store.appendProjectEventOnce({
    projectId,
    kind: 'decision-pending',
    dedupeKey: `github-config:${projectId}`,
    payload: JSON.stringify({
      detail: `GitHub 监视配置无法读取：${problem}`
    }),
    at: input.now()
  })
  if (wrote) {
    emitStewardChanged('decision', projectId)
  }
}

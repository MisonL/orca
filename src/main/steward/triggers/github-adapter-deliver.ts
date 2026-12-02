/**
 * What the GitHub poll does with what it read (M4 §5.1/§5.2): resolve the configured watches, record
 * every event with the admission gate's verdict, and hand an admitted delivery to the router.
 *
 * Split from the poller so each file stays one responsibility: `github-adapter.ts` asks `gh` and
 * turns answers into events; this file decides what the ledger and the router do with them.
 */
import { randomUUID } from 'node:crypto'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type {
  StewardGithubSettings,
  StewardGithubWatch
} from '../../../shared/steward-settings-types'
import { emitStewardChanged } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import { admitEvent } from './admission'
import type { AvailablePrerequisites, ExternalEventState } from './trigger-model'
import {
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
export type PlannedWatch = { projectId: string; repo: GithubRepoRef; ref: string; ci: boolean }

/** Record one event with the gate's verdict, and hand an admitted delivery to the router. */
export function deliverEvent(
  input: DeliverInput,
  projectId: string,
  projectKnown: boolean,
  event: GithubPolledEvent,
  at: number
): 'recorded' | 'blocked' | 'replayed' {
  const admitted = admitEvent({
    projectKnown,
    // The platform addressed this event to the account itself (assigned, mentioned): "was this
    // meant for me" is what `gh`'s query already answered — unlike IM, there is no message body to
    // distrust (§5.3's allow-list is the IM rule).
    senderAllowed: true,
    chatEventsThisMinute: 0,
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
    if (projectKnown) {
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
        reportConfig(projectId, input, watch)
      }
      continue
    }
    const ref = repo.host === 'github.com' ? repo.ownerRepo : `${repo.host}/${repo.ownerRepo}`
    if (seen.has(ref)) {
      continue
    }
    seen.add(ref)
    plan.push({ projectId, repo, ref, ci: watch?.ci !== false })
  }
  return plan
}

/** Tell a person their watch cannot run — once per project, however many passes notice it. */
function reportConfig(
  projectId: string,
  input: Pick<DeliverInput, 'store' | 'now'>,
  watch: StewardGithubWatch | undefined
): void {
  const wrote = input.store.appendProjectEventOnce({
    projectId,
    kind: 'decision-pending',
    dedupeKey: `github-config:${projectId}`,
    payload: JSON.stringify({
      detail: `GitHub 监视配置无法读取：repo=${JSON.stringify(watch?.repo ?? null)}。仓库应写成 host/owner/repo 或 owner/repo。`
    }),
    at: input.now()
  })
  if (wrote) {
    emitStewardChanged('decision', projectId)
  }
}

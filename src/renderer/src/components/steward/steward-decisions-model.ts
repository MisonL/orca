/**
 * The pure half of the 待你拍板 pane: which decisions are waiting, in what order, and how a card words
 * the entry behind it.
 *
 * Ordering lives here, not in the component, for the same reason the ledger's does: it is a rule the
 * badge, the list and any future count must agree on. The two categories are merged by their own
 * decision timestamps — a blocked run by when it ended, a failed launch by when it was recorded —
 * so the newest thing that needs a person is always the first one on screen.
 */
import type {
  StewardDecisionView,
  StewardEventKind,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'
import {
  cardActions,
  cardSpecOf,
  decisionIdOf,
  type StewardCardAction
} from './steward-decisions-cards'
import { formatLedgerRunAnchor, projectDisplayName, runStateLabel } from './steward-ledger-model'
import { upgradeInterruptionTitle } from './steward-history-copy'
import {
  isPendingProjectEvent,
  isPendingProjectEventKind,
  isPendingRun,
  isPendingRunState
} from './steward-view-types'

export type StewardRunDecision = {
  source: 'run'
  key: string
  /**
   * The decision time is when the session ended (`endedAt`, falling back to `updatedAt` for a run
   * the ledger has not given an end). Confirming or undoing writes a `human-action` event and so
   * refreshes `updatedAt` — neither may move this stamp, or "recently handled" would show when a
   * person clicked instead of when the session actually stopped (R22).
   */
  at: number
  projectName: string
  run: StewardRunView
}

export type StewardProjectEventDecision = {
  source: 'project-event'
  key: string
  /** The event's own ledger timestamp. */
  at: number
  projectName: string
  event: StewardProjectEventView
  /** §2.4: the card's own buttons, in the design's order. Empty for a kind with no card. */
  actions: StewardCardAction[]
  /** The router decision that wrote the card, when `steward:listDecisions` named one. */
  decisionId?: number
}

export type StewardDecisionItem = StewardRunDecision | StewardProjectEventDecision

export type StewardDecisions = {
  /** Everything still waiting on a person, newest first. */
  pending: StewardDecisionItem[]
  /** Everything a person has already answered, newest first: the pane's undo list (§7.5). */
  handled: StewardDecisionItem[]
}

/** Every decision in the ledger, as both lists. Answered items are excluded from `pending` by the predicate. */
export function buildDecisions(
  projects: readonly StewardProjectView[],
  runs: readonly StewardRunView[],
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>,
  /**
   * M3 (R11-6): the router's decisions. They name the card they escalated, which is how a
   * `decision-pending` card gets the `decisionId` its "approve this once" carries.
   */
  decisions: readonly StewardDecisionView[] = []
): StewardDecisions {
  const names = new Map(projects.map((project) => [project.id, project.worktreeId]))
  const items: StewardDecisionItem[] = []

  for (const run of runs) {
    if (isPendingRun(run)) {
      items.push(runDecision(run, names))
      continue
    }
    // An answered run keeps its terminal state — the marker is not a state change — so the handled
    // list is "this category, answered", not "any run carrying a marker".
    if (isPendingRunState(run.state) && run.handled) {
      items.push(runDecision(run, names))
    }
  }
  for (const events of Object.values(projectEvents)) {
    for (const event of events) {
      if (!isPendingProjectEventKind(event.kind)) {
        continue
      }
      if (isPendingProjectEvent(event) || event.handled) {
        items.push(eventDecision(event, names, decisionIdOf(event.id, decisions)))
      }
    }
  }

  const ordered = items.toSorted(compareDecisions)
  return {
    pending: ordered.filter((item) => !isHandledDecision(item)),
    handled: ordered.filter(isHandledDecision)
  }
}

export function isHandledDecision(item: StewardDecisionItem): boolean {
  return item.source === 'run' ? item.run.handled : item.event.handled
}

/** R12's key, applied to a merged list: newest first, and a same-millisecond tie is still deterministic. */
function compareDecisions(left: StewardDecisionItem, right: StewardDecisionItem): number {
  return right.at - left.at || (left.key < right.key ? 1 : left.key > right.key ? -1 : 0)
}

function runDecision(
  run: StewardRunView,
  projectWorktrees: ReadonlyMap<string, string>
): StewardRunDecision {
  return {
    source: 'run',
    key: `run:${run.id}`,
    // A decision is dated by the fact it is about — the session ending — not by the answer that
    // followed it: answering refreshes `updatedAt` and must not reorder or re-time the card.
    at: run.endedAt ?? run.updatedAt,
    projectName: projectName(run.projectId, run.worktreeId, projectWorktrees),
    run
  }
}

function eventDecision(
  event: StewardProjectEventView,
  projectWorktrees: ReadonlyMap<string, string>,
  decisionId: number | undefined
): StewardProjectEventDecision {
  return {
    source: 'project-event',
    key: `event:${String(event.id)}`,
    at: event.at,
    // A project-level event carries no path of its own, so it borrows the project's worktree.
    projectName: projectName(event.projectId, '', projectWorktrees),
    event,
    actions: cardActions({ kind: event.kind, eventId: event.id, decisionId, hasRun: event.hasRun }),
    ...(decisionId === undefined ? {} : { decisionId })
  }
}

/** §6.8: the name comes from the worktree path. A run's own path wins; the project id is the last resort. */
function projectName(
  projectId: string,
  worktreeId: string,
  projectWorktrees: ReadonlyMap<string, string>
): string {
  const path = worktreeId !== '' ? worktreeId : (projectWorktrees.get(projectId) ?? '')
  return path === '' ? projectId : projectDisplayName(path)
}

/** The session anchor the card shows: the folder the run was started in. */
export function decisionRunAnchor(run: StewardRunView): string {
  return formatLedgerRunAnchor(run)
}

/** One run event in words. The payload never reaches this function — only the kind does. */
export function runEventKindLabel(kind: StewardEventKind): string {
  switch (kind) {
    case 'started':
      return translate(
        'auto.components.steward.steward.decisions.model.eventStarted',
        'Session started'
      )
    case 'prompt':
      return translate('auto.components.steward.steward.decisions.model.eventPrompt', 'Prompt sent')
    case 'tool':
      return translate('auto.components.steward.steward.decisions.model.eventTool', 'Tool ran')
    case 'report':
      return translate('auto.components.steward.steward.decisions.model.eventReport', 'Report')
    case 'human-input':
      return translate(
        'auto.components.steward.steward.decisions.model.eventHumanInput',
        'Answer given'
      )
    case 'finished':
      return translate(
        'auto.components.steward.steward.decisions.model.eventFinished',
        'Session finished'
      )
    case 'failed':
      return translate(
        'auto.components.steward.steward.decisions.model.eventFailed',
        'Session failed'
      )
    case 'recovery':
      return translate('auto.components.steward.steward.decisions.model.eventRecovery', 'Recovery')
    case 'archived':
      return translate(
        'auto.components.steward.steward.decisions.model.eventArchived',
        'Session archived'
      )
    case 'human-action':
      return translate(
        'auto.components.steward.steward.decisions.model.eventHumanAction',
        'Answered by a person'
      )
    case 'command':
      return translate(
        'auto.components.steward.steward.decisions.model.eventCommand',
        'Acceptance command ran'
      )
    case 'evidence-bypass':
      return translate(
        'auto.components.steward.steward.decisions.model.eventEvidenceBypass',
        'Acceptance command bypassed'
      )
    case 'watchdog-terminated':
      return translate(
        'auto.components.steward.steward.decisions.model.eventWatchdogTerminated',
        'Stopped by the watchdog'
      )
  }
}

/** The card's chip tone: the two "a person must act" categories read destructive, the rest muted. */
export function chipClass(item: StewardDecisionItem): string {
  if (item.source === 'run') {
    return item.run.state === 'needs-human'
      ? 'bg-destructive/10 text-destructive'
      : 'bg-muted text-muted-foreground'
  }
  const category = cardSpecOf(item.event.kind)?.category
  return category === 'legacy' || category === 'failure' || category === 'decision'
    ? 'bg-destructive/10 text-destructive'
    : 'bg-muted text-muted-foreground'
}

/**
 * A card's title. M3 cards carry their own title (design §2.4); M2's blocked runs keep the run-state
 * word they always had and a failed launch keeps its own.
 */
export function decisionTitle(item: StewardDecisionItem): string {
  if (item.source === 'run') {
    return runStateLabel(item.run.state)
  }
  // §6.3: an upgrade's interruption was continued, so it must not read as an unknown process.
  const upgrade = upgradeInterruptionTitle(item.event)
  return upgrade ?? cardSpecOf(item.event.kind)?.title ?? item.event.kind
}

/** R22: a card is dated by its own stamp, never by `run.updatedAt` (which moves when answered). */
export function decisionTime(item: StewardDecisionItem): number {
  return item.at
}

/** M2's marker is the only answer for a run or a failed launch; M3 cards answer through the router. */
export function answersWithMarker(item: StewardDecisionItem): boolean {
  return item.source === 'run' || item.event.kind === 'launch-failed'
}

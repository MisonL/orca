/**
 * The remote pane's pure half: narrowing what crosses IPC, merging a full read into the rows already
 * on screen, and which answers a decision still accepts.
 *
 * Everything here is defensive by construction — the answer came off a socket, so a value is either
 * the shape this build wrote or it is dropped, and nothing is coerced into looking right.
 */
import type {
  StewardRemoteDecision,
  StewardRemoteOutcome,
  StewardRemoteProject,
  StewardRemoteSummary
} from '../../../../shared/steward-remote-types'
import type { HumanAction } from '../../../../shared/steward-m3-types'
import { cardActions, isCardKind, type StewardCardAction } from './steward-decisions-cards'

const BUDGET_BASES = new Set(['session', 'tokens', 'run-count'])

function countOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** A summary, or null when any field it claims is not the shape this build reads. */
export function narrowRemoteSummary(value: unknown): StewardRemoteSummary | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  const ledgerMaxUpdatedAt = countOf(record['ledgerMaxUpdatedAt'])
  const projects = countOf(record['projects'])
  const openRuns = countOf(record['openRuns'])
  const pendingDecisions = countOf(record['pendingDecisions'])
  const pendingCards = countOf(record['pendingCards'])
  if (
    ledgerMaxUpdatedAt === null ||
    projects === null ||
    openRuns === null ||
    pendingDecisions === null ||
    pendingCards === null
  ) {
    return null
  }
  const basis = record['budgetBasis']
  return {
    ledgerMaxUpdatedAt,
    projects,
    openRuns,
    pendingDecisions,
    pendingCards,
    // A host that predates §9's tally omits it; the pane then says nothing about unpriced runs
    // rather than quoting a zero it never counted. The other counts stay mandatory: a summary
    // missing one of those is a shape this build did not write.
    unpricedEndedRuns: countOf(record['unpricedEndedRuns']),
    // §8.2: the pause is a timestamp, not a verdict — the view compares it with its own clock.
    // A value that is not a finite number reads as "no pause", the same as an absent one.
    globalPausedUntil: countOf(record['globalPausedUntil']),
    budgetBasis:
      typeof basis === 'string' && BUDGET_BASES.has(basis)
        ? (basis as StewardRemoteSummary['budgetBasis'])
        : null
  }
}

/**
 * The rows array a result carries, or null when the answer is not a windowed read or any row fails
 * its guard. All-or-nothing on purpose: the merge keeps rows a read did not return (a truncation
 * must not delete rows), so silently filtering a malformed row would leave the pane serving a
 * half-window that looks fresh — a row this build cannot read means the window cannot be trusted.
 */
export function narrowRemoteRows<T>(value: unknown, isRow: (row: unknown) => row is T): T[] | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const rows = (value as Record<string, unknown>)['rows']
  if (!Array.isArray(rows)) {
    return null
  }
  const kept: T[] = []
  for (const row of rows) {
    if (!isRow(row)) {
      return null
    }
    kept.push(row)
  }
  return kept
}

export function isRemoteDecision(row: unknown): row is StewardRemoteDecision {
  if (typeof row !== 'object' || row === null) {
    return false
  }
  const record = row as Record<string, unknown>
  return (
    typeof record['decisionRef'] === 'string' &&
    typeof record['projectRef'] === 'string' &&
    typeof record['targetId'] === 'string' &&
    (record['stage'] === 'pending' || record['stage'] === 'applied') &&
    typeof record['at'] === 'number'
  )
}

export function isRemoteOutcome(row: unknown): row is StewardRemoteOutcome {
  if (typeof row !== 'object' || row === null) {
    return false
  }
  const record = row as Record<string, unknown>
  return (
    typeof record['ref'] === 'string' &&
    typeof record['projectRef'] === 'string' &&
    typeof record['state'] === 'string' &&
    typeof record['label'] === 'string' &&
    typeof record['at'] === 'number'
  )
}

const PROJECT_KINDS: ReadonlySet<string> = new Set(['git', 'folder'])
const PERMISSION_LEVELS: ReadonlySet<string> = new Set(['restricted', 'standard', 'full'])

/**
 * A project row: the whole DTO is validated, not only the fields the pane happens to read today —
 * the predicate's type says `StewardRemoteProject`, so a later reader of `kind` or
 * `permissionLevel` can trust it the way the guards' other consumers trust theirs. `autoPaused`
 * decides which way the pause control goes, so a value that is not a boolean drops the row rather
 * than being guessed at. The display name is optional (a host may predate it); an empty one is
 * accepted and renders as the ref fallback, because "no name" is a display state, not a broken row.
 * A name carrying a path separator violates §6.4's no-path-shaped-strings rule outright — this
 * build never writes one, so the row fails its guard instead of rendering a leak.
 */
export function isRemoteProject(row: unknown): row is StewardRemoteProject {
  if (typeof row !== 'object' || row === null) {
    return false
  }
  const record = row as Record<string, unknown>
  return (
    typeof record['projectRef'] === 'string' &&
    record['projectRef'] !== '' &&
    (record['displayName'] === undefined ||
      (typeof record['displayName'] === 'string' &&
        !record['displayName'].includes('/') &&
        !record['displayName'].includes('\\'))) &&
    typeof record['kind'] === 'string' &&
    PROJECT_KINDS.has(record['kind']) &&
    typeof record['permissionLevel'] === 'string' &&
    PERMISSION_LEVELS.has(record['permissionLevel']) &&
    typeof record['autoPaused'] === 'boolean' &&
    typeof record['createdAt'] === 'number'
  )
}

/**
 * A full read merged into what is already on screen: new rows replace same-key old ones, and rows
 * the read did not return stay — a transient truncation must not make rows vanish from the pane.
 * Order is the ledger's (`at`, then key), so a refresh never shuffles rows under the cursor.
 */
export function mergeRemoteRows<T>(
  previous: readonly T[],
  incoming: readonly T[],
  keyOf: (row: T) => string
): T[] {
  const byKey = new Map<string, T>()
  for (const row of previous) {
    byKey.set(keyOf(row), row)
  }
  for (const row of incoming) {
    byKey.set(keyOf(row), row)
  }
  return [...byKey.values()]
}

/** The two answers a still-open card accepts; an applied decision has nothing left to answer. */
export function remoteDecisionActions(
  stage: StewardRemoteDecision['stage']
): readonly ('approve-dispatch-once' | 'reject-dispatch')[] {
  return stage === 'pending' ? ['approve-dispatch-once', 'reject-dispatch'] : []
}

/** The card handle the host wrote, parsed only after it matches: nothing is guessed from a ref. */
const CARD_TARGET = /^event:(\d+)$/

/**
 * The answers a remote card offers, from the desktop's own table (`cardActions`) — the whole point
 * of §6.4's "the same questions, answered from elsewhere": a card must not offer one set of buttons
 * on the machine that owns it and another on the machine looking in.
 *
 * A row is answerable only when the host sent everything the answer needs: the card's kind, the
 * handle the answer names, and whether it names a run. A host that predates one of those is shown
 * the card without buttons instead of guessed at — an answer built on a guess is a refusal the
 * person cannot explain.
 */
export function remoteCardActions(row: StewardRemoteOutcome): RemoteCardAction[] {
  if (
    row.kind !== 'card' ||
    row.state !== 'pending' ||
    row.cardKind === undefined ||
    row.hasRun === undefined
  ) {
    return []
  }
  // The kind came off a socket: the answer table has no default branch, so an unknown one would throw
  // here, in a render, taking the whole pane with it.
  if (!isCardKind(row.cardKind)) {
    return []
  }
  const match = CARD_TARGET.exec(row.targetId ?? '')
  if (match === null) {
    return []
  }
  return cardActions({
    kind: row.cardKind,
    eventId: Number(match[1]),
    hasRun: row.hasRun
  }).filter(isSendableAnswer)
}

/** The actions a person may actually send over RPC: everything but M2's own IPC marker. */
export type RemoteCardAction = StewardCardAction & { action: HumanAction }

/**
 * `mark-handled` is M2's own IPC marker, and the remote surface has no such method: a card whose only
 * answer it is (`launch-failed`) has no answer over RPC, so no button is offered for it.
 */
function isSendableAnswer(action: StewardCardAction): action is RemoteCardAction {
  return action.action !== 'mark-handled'
}

/**
 * The deadline §8.2 gives a manual pause: the next local midnight (the same daily expiry the
 * ledger's automatic pauses use). Computed in the viewer's local zone, because "until tomorrow" is
 * the person's tomorrow, not the host's.
 */
export function nextLocalMidnight(now: number): number {
  const next = new Date(now)
  next.setHours(24, 0, 0, 0)
  return next.getTime()
}

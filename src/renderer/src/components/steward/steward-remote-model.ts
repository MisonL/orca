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

/** The rows array a result carries, or null when the answer is not a windowed read. */
export function narrowRemoteRows<T>(value: unknown, isRow: (row: unknown) => row is T): T[] | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const rows = (value as Record<string, unknown>)['rows']
  return Array.isArray(rows) ? rows.filter(isRow) : null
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

export function isRemoteProject(row: unknown): row is StewardRemoteProject {
  if (typeof row !== 'object' || row === null) {
    return false
  }
  const record = row as Record<string, unknown>
  return typeof record['projectRef'] === 'string' && typeof record['createdAt'] === 'number'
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

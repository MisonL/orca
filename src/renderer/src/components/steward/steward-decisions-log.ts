/**
 * 接班会's log (design §6.1 / R11-9): which judgements are narrated, how the silent ones fold into
 * one count line, and how long ago the steward last judged. Split from `steward-decisions-cards.ts`
 * because the card table and this log are two rules, not one file's worth of lines.
 */
import type { StewardDecisionView } from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'

/** The narrated kinds: everything else is not "what the steward did" but a count. */
export type StewardDecisionLogKind = 'dispatch' | 'accept' | 'escalate' | 'retry'

const NARRATED_KINDS: ReadonlySet<string> = new Set<StewardDecisionLogKind>([
  'dispatch',
  'accept',
  'escalate',
  'retry'
])

export type StewardDecisionLogRow = {
  id: number
  at: number
  kind: StewardDecisionLogKind
  /** Whether the row is an escalation the router reached because a person vetoed a rule. */
  vetoed: boolean
  /** Whether the judgement handed something to a person, whatever the verdict's kind was. */
  escalated: boolean
  headline: string
}

export type StewardDecisionLogFolded = {
  waits: number
  budget: number
  defer: number
}

export type StewardDecisionLog = {
  /** Newest first, at most `limit` (default 50). */
  rows: StewardDecisionLogRow[]
  /** The silent judgements, counted rather than listed. */
  folded: StewardDecisionLogFolded
  /** Whether the ledger held more narrated rows than the list shows. */
  truncated: boolean
  /** The newest decision's stamp, whatever kind it was — the "last judged N minutes ago" anchor. */
  latestAt: number | null
}

/** The default and the cap: one screen of "what happened", never an unbounded read. */
export const DECISION_LOG_LIMIT = 50

function headlineOf(kind: StewardDecisionLogKind, vetoed: boolean, escalated: boolean): string {
  switch (kind) {
    case 'dispatch':
      return translate(
        'auto.components.steward.steward.decisions.log.dispatch',
        'Dispatched a task'
      )
    case 'accept':
      // `escalateVetoedRetry` records an accepted report that is handed to a person instead of being
      // acted on; narrating that as an acceptance would say the opposite of what happened.
      return escalated
        ? translate(
            'auto.components.steward.steward.decisions.log.acceptEscalated',
            'Handed to you to decide what to do with the output'
          )
        : translate('auto.components.steward.steward.decisions.log.accept', 'Accepted the output')
    case 'escalate':
      return vetoed
        ? translate(
            'auto.components.steward.steward.decisions.log.escalateVetoed',
            'You vetoed an automatic rule, so it is yours to decide'
          )
        : translate(
            'auto.components.steward.steward.decisions.log.escalate',
            'Handed to you to decide'
          )
    case 'retry':
      // No `retry` reason ever carries the veto prefix: the one producer of it (`evaluate.ts`) always
      // records `escalate`, so a vetoed-retry wording here would be a branch no decision can reach.
      return translate('auto.components.steward.steward.decisions.log.retry', 'Will retry once')
  }
}

function logRow(decision: StewardDecisionView): StewardDecisionLogRow {
  const kind = decision.verdict.kind as StewardDecisionLogKind
  return {
    id: decision.id,
    at: decision.at,
    kind,
    vetoed: decision.vetoed,
    escalated: decision.escalated,
    headline: headlineOf(kind, decision.vetoed, decision.escalated)
  }
}

/**
 * 接班会's "what the steward did" (§6.1 / R11-9): applied dispatch / accept / escalate / retry
 * judgements since the visit anchor, newest first, at most `limit`. `wait` / `budget` / `defer` are
 * counters, never rows. `lastSeenAt === 0` is a first visit and narrates the whole ledger, exactly
 * as the briefing's own window does.
 *
 * `latestAt` is read from every decision, filtered or not: "last judged" is a clock, not a list.
 * The folded counts cover exactly the decisions handed in — the page reads the newest 50, so a
 * window that does not reach the visit anchor undercounts the silent judgements (review 11A S5).
 * There is no second read for them: the window is the log, not a sample of it.
 */
export function summarizeDecisions(
  decisions: readonly StewardDecisionView[],
  lastSeenAt: number,
  limit = DECISION_LOG_LIMIT
): StewardDecisionLog {
  const firstVisit = lastSeenAt === 0
  const since = (at: number): boolean => firstVisit || at > lastSeenAt
  const folded: StewardDecisionLogFolded = { waits: 0, budget: 0, defer: 0 }
  const narrated: StewardDecisionLogRow[] = []
  let latestAt: number | null = null

  for (const decision of decisions) {
    latestAt = latestAt === null ? decision.at : Math.max(latestAt, decision.at)
    if (decision.stage !== 'applied' || !since(decision.at)) {
      continue
    }
    if (NARRATED_KINDS.has(decision.verdict.kind)) {
      narrated.push(logRow(decision))
      continue
    }
    if (decision.verdict.kind === 'wait') {
      folded.waits += 1
    } else if (decision.verdict.kind === 'budget') {
      folded.budget += 1
    } else if (decision.verdict.kind === 'defer') {
      folded.defer += 1
    }
  }

  const ordered = narrated.toSorted((left, right) => right.at - left.at || right.id - left.id)
  return {
    rows: ordered.slice(0, limit),
    folded,
    truncated: ordered.length > limit,
    latestAt
  }
}

/** One line for the folded counters; null when every counter is zero. */
export function foldedLine(folded: StewardDecisionLogFolded): string | null {
  const parts: string[] = []
  if (folded.waits > 0) {
    parts.push(
      translate('auto.components.steward.steward.decisions.log.foldedWaits', '{{value0}} waits', {
        value0: String(folded.waits)
      })
    )
  }
  if (folded.budget > 0) {
    parts.push(
      translate(
        'auto.components.steward.steward.decisions.log.foldedBudget',
        '{{value0}} budget stops',
        {
          value0: String(folded.budget)
        }
      )
    )
  }
  if (folded.defer > 0) {
    parts.push(
      translate('auto.components.steward.steward.decisions.log.foldedDefer', '{{value0}} queued', {
        value0: String(folded.defer)
      })
    )
  }
  return parts.length === 0
    ? null
    : translate('auto.components.steward.steward.decisions.log.folded', 'Also: {{value0}}', {
        value0: parts.join(', ')
      })
}

/** Whole minutes from a stamp to now, floored at 0; null when there is no stamp. */
export function minutesAgo(at: number | null, now: number): number | null {
  return at === null ? null : Math.max(0, Math.floor((now - at) / 60_000))
}

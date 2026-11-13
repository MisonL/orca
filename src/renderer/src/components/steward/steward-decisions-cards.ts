/**
 * The纯 function half of 待你拍板's M3 cards (design §2.4): which six project-event kinds become a
 * card, what each card is called, what a person can answer on it, and how the 接班会 log reads the
 * router's judgements.
 *
 * The kind → category map is written out, not inferred: `interrupted` and `router-error` share the
 * "failure, needs handling" category but word and act differently, and `admission-deferred` is not
 * a question at all. `launch-failed` is not an M3 card; it keeps M2's wording and its
 * `steward:setDecisionHandled` answer, so the category `legacy` never gets a router action.
 */
import type { HumanAction } from '../../../../shared/steward-m3-types'
import type {
  StewardDecisionView,
  StewardProjectEventKind
} from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'

// The log and the refusal copy live in their own modules; re-exported so card callers import one path.
export { answerFailureMessage, type StewardViewErrorCode } from './steward-decisions-answer-copy'
export {
  DECISION_LOG_LIMIT,
  foldedLine,
  minutesAgo,
  summarizeDecisions,
  type StewardDecisionLog,
  type StewardDecisionLogFolded,
  type StewardDecisionLogKind,
  type StewardDecisionLogRow
} from './steward-decisions-log'

/** The five visible categories of §2.4, plus M2's failed launch. */
export type StewardCardCategory =
  | 'decision'
  | 'evidence'
  | 'failure'
  | 'budget'
  | 'stalled'
  | 'legacy'

/** A card answer: the seven router actions, or M2's marker which is not a router action. */
export type StewardCardActionId = HumanAction | 'mark-handled'

export type StewardCardSpec = {
  category: StewardCardCategory
  title: string
  /** The one sentence a card adds under its title, when it has one (the budget card's resume time). */
  note?: string
  actions: readonly StewardCardActionId[]
}

/** One button on a card, addressed the way the router resolves it (`event:<id>`). */
export type StewardCardAction = {
  action: StewardCardActionId
  label: string
  targetId: string
  decisionId?: number
  /** `redo-output` reads the feedback field; no other answer does. */
  takesFeedback?: boolean
}

/** The written table: six M3 kinds, the five categories, and M2's legacy card. */
const CARD_SPECS: Readonly<Record<StewardProjectEventKind, StewardCardSpec | null>> = {
  'decision-pending': {
    category: 'decision',
    title: translate(
      'auto.components.steward.steward.decisions.cards.titleDecisionPending',
      'Needs your call'
    ),
    actions: ['approve-dispatch-once', 'reject-dispatch']
  },
  'evidence-passed': {
    category: 'evidence',
    title: translate(
      'auto.components.steward.steward.decisions.cards.titleEvidencePassed',
      'Evidence passed, ready for you'
    ),
    actions: ['accept-output', 'redo-output']
  },
  'router-error': {
    category: 'failure',
    title: translate(
      'auto.components.steward.steward.decisions.cards.titleRouterError',
      'This round failed and needs handling'
    ),
    actions: ['acknowledge', 'retry-once', 'reject-dispatch']
  },
  interrupted: {
    category: 'failure',
    title: translate(
      'auto.components.steward.steward.decisions.cards.titleInterrupted',
      'Process state unknown (it may still be running)'
    ),
    actions: ['acknowledge', 'retry-once', 'stop-run']
  },
  'budget-stop': {
    category: 'budget',
    title: translate(
      'auto.components.steward.steward.decisions.cards.titleBudgetStop',
      'Today’s budget is used up'
    ),
    note: translate(
      'auto.components.steward.steward.decisions.cards.budgetResume',
      'No new tasks today; dispatch resumes tomorrow at 00:00'
    ),
    actions: []
  },
  stalled: {
    category: 'stalled',
    title: translate(
      'auto.components.steward.steward.decisions.cards.titleStalled',
      'No progress for 2 hours'
    ),
    actions: ['acknowledge', 'stop-run']
  },
  'launch-failed': {
    category: 'legacy',
    title: translate(
      'auto.components.steward.steward.decisions.pane.launchFailed',
      'Launch failed'
    ),
    actions: ['mark-handled']
  },
  // Not questions: a note, a permission change, and the silent queue position.
  'permission-changed': null,
  note: null,
  'admission-deferred': null
}

/** The spec for a kind, or null when the kind never reaches a card. */
export function cardSpecOf(kind: StewardProjectEventKind): StewardCardSpec | null {
  return CARD_SPECS[kind]
}

/** A card's title, or null for a kind with no card. The view uses this for its chip. */
export function cardTitle(kind: StewardProjectEventKind): string | null {
  return CARD_SPECS[kind]?.title ?? null
}

function actionLabel(kind: StewardProjectEventKind, action: StewardCardActionId): string {
  switch (action) {
    case 'approve-dispatch-once':
      return translate(
        'auto.components.steward.steward.decisions.cards.approveOnce',
        'Approve this one dispatch'
      )
    case 'reject-dispatch':
      // The same router action asks two different questions: a pending decision is rejected, a
      // failed run is given up on (design §2.4).
      return kind === 'router-error'
        ? translate('auto.components.steward.steward.decisions.cards.giveUp', 'Give up')
        : translate('auto.components.steward.steward.decisions.cards.reject', 'Reject')
    case 'accept-output':
      return translate(
        'auto.components.steward.steward.decisions.cards.accept',
        'Accept the output'
      )
    case 'redo-output':
      return translate('auto.components.steward.steward.decisions.cards.redo', 'Redo with feedback')
    case 'acknowledge':
      return translate(
        'auto.components.steward.steward.decisions.cards.acknowledge',
        'Mark as handled'
      )
    case 'retry-once':
      return translate('auto.components.steward.steward.decisions.cards.retry', 'Retry once')
    case 'stop-run':
      return translate(
        'auto.components.steward.steward.decisions.cards.stop',
        kind === 'stalled' ? 'Ask it to stop' : 'Stop'
      )
    case 'mark-handled':
      return translate(
        'auto.components.steward.steward.decisions.pane.markHandled',
        'Mark as handled'
      )
  }
}

/**
 * The buttons one card offers, in the order the design lists them. Every card kind has the answers
 * §2.4 gives it; a card the ledger holds without its run is refused by the router (the answer is not
 * silently dropped here, because the view cannot tell a stale card from a real one).
 */
export function cardActions(input: {
  kind: StewardProjectEventKind
  eventId: number
  decisionId?: number
}): StewardCardAction[] {
  const spec = cardSpecOf(input.kind)
  if (spec === null) {
    return []
  }
  const targetId = `event:${String(input.eventId)}`
  return spec.actions.map((action) => ({
    action,
    label: actionLabel(input.kind, action),
    targetId,
    ...(action === 'approve-dispatch-once' && input.decisionId !== undefined
      ? { decisionId: input.decisionId }
      : {}),
    ...(action === 'redo-output' ? { takesFeedback: true } : {})
  }))
}

/**
 * The decision that wrote a card: a decision records the card it escalated as
 * `produced.escalation.projectEventId`. An open claim wins over a settled one — a resumed judgement
 * is the one a person's answer is about — and otherwise the newest id wins.
 */
export function decisionIdOf(
  eventId: number,
  decisions: readonly StewardDecisionView[]
): number | undefined {
  let open: number | undefined
  let settled: number | undefined
  for (const decision of decisions) {
    if (decision.produced?.escalation?.projectEventId !== eventId) {
      continue
    }
    if (decision.stage === 'pending') {
      open = open === undefined ? decision.id : Math.max(open, decision.id)
    } else {
      settled = settled === undefined ? decision.id : Math.max(settled, decision.id)
    }
  }
  return open ?? settled
}

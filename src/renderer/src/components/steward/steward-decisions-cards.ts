/**
 * The pure-function half of 待你拍板's M3 cards (design §2.4): which six project-event kinds become a
 * card, what each card is called, what a person can answer on it, and how the 接班会 log reads the
 * router's judgements.
 *
 * The kind → category map is written out, not inferred: `interrupted` and `router-error` share the
 * "failure, needs handling" category but word and act differently, and `admission-deferred` is not
 * a question at all. The answer table for `budget-stop` is the 2026-11-13 controller ruling (§2.4
 * was amended, not this file). `launch-failed` is not an M3 card; it keeps M2's wording and its
 * `steward:setDecisionHandled` answer, so the category `legacy` never gets a router action.
 */
import type { HumanAction } from '../../../../shared/steward-m3-types'
import type {
  StewardDecisionView,
  StewardProjectEventKind
} from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'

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

/**
 * Whether a value off the wire names a kind this table knows. The lookup below is by key, and
 * `CARD_SPECS` holds no default branch: an unknown kind reaches `definition.actions` and throws, so
 * a caller that received one must ask here first.
 */
export function isCardKind(value: unknown): value is StewardProjectEventKind {
  return typeof value === 'string' && Object.hasOwn(CARD_SPECS, value)
}

/**
 * The table stores only what does not depend on language: category and answers. Titles and notes are
 * translated at call time (`cardTitle` / `cardNote`), so a language switch is reflected immediately —
 * a table that translated itself at module load would freeze the wording at the startup language.
 */
type CardSpecDefinition = {
  category: StewardCardCategory
  actions: readonly StewardCardActionId[]
}

/** The written table: six M3 kinds, the five categories, and M2's legacy card. */
const CARD_SPECS: Readonly<Record<StewardProjectEventKind, CardSpecDefinition | null>> = {
  'decision-pending': {
    category: 'decision',
    actions: ['approve-dispatch-once', 'reject-dispatch']
  },
  'evidence-passed': {
    category: 'evidence',
    actions: ['accept-output', 'redo-output']
  },
  'router-error': {
    category: 'failure',
    actions: ['acknowledge', 'retry-once', 'reject-dispatch']
  },
  interrupted: {
    category: 'failure',
    actions: ['acknowledge', 'retry-once', 'stop-run']
  },
  'budget-stop': {
    category: 'budget',
    // The card is the only place a person sees the stop, and the ledger keeps asking until it is
    // acknowledged (§2.4 as amended in review 11A): one acknowledge per day, not an unbounded badge.
    actions: ['acknowledge']
  },
  stalled: {
    category: 'stalled',
    actions: ['acknowledge', 'stop-run']
  },
  // The progress watchdog's alert: the same two answers as a stall, because the question is the same
  // one — keep waiting, or stop it now.
  'progress-stalled': {
    category: 'stalled',
    actions: ['acknowledge', 'stop-run']
  },
  'launch-failed': {
    category: 'legacy',
    actions: ['mark-handled']
  },
  // Not questions: a note, a permission change, the silent queue position, and §9's reclaim audit.
  'permission-changed': null,
  note: null,
  'admission-deferred': null,
  'budget-reservation-reclaimed': null
}

/**
 * A card's title, or null for a kind with no card. Every call is a literal `translate` — the runtime
 * catalog only sees literal defaults — and it resolves at call time so a language switch is
 * reflected on the next render.
 */
export function cardTitle(kind: StewardProjectEventKind): string | null {
  switch (kind) {
    case 'decision-pending':
      return translate(
        'auto.components.steward.steward.decisions.cards.titleDecisionPending',
        'Needs your call'
      )
    case 'evidence-passed':
      return translate(
        'auto.components.steward.steward.decisions.cards.titleEvidencePassed',
        'Evidence passed, ready for you'
      )
    case 'router-error':
      return translate(
        'auto.components.steward.steward.decisions.cards.titleRouterError',
        'This round failed and needs handling'
      )
    case 'interrupted':
      return translate(
        'auto.components.steward.steward.decisions.cards.titleInterrupted',
        'Process state unknown (it may still be running)'
      )
    case 'budget-stop':
      return translate(
        'auto.components.steward.steward.decisions.cards.titleBudgetStop',
        'Today’s budget is used up'
      )
    case 'stalled':
      return translate(
        'auto.components.steward.steward.decisions.cards.titleStalled',
        'No progress for 2 hours'
      )
    case 'progress-stalled':
      return translate(
        'auto.components.steward.steward.decisions.cards.titleProgressStalled',
        'Commands keep failing'
      )
    case 'launch-failed':
      return translate(
        'auto.components.steward.steward.decisions.pane.launchFailed',
        'Launch failed'
      )
    case 'permission-changed':
    case 'note':
    case 'admission-deferred':
    case 'budget-reservation-reclaimed':
      return null
  }
}

/** The one sentence a card adds under its title, when it has one (the budget card's resume time). */
function cardNote(kind: StewardProjectEventKind): string | undefined {
  return kind === 'budget-stop'
    ? translate(
        'auto.components.steward.steward.decisions.cards.budgetResume',
        'No new tasks today; dispatch resumes tomorrow at 00:00'
      )
    : undefined
}

/**
 * The spec for a kind, resolved against the current language at call time. Null when the kind never
 * reaches a card; a language switch is visible on the next call.
 */
export function cardSpecOf(kind: StewardProjectEventKind): StewardCardSpec | null {
  const definition = CARD_SPECS[kind]
  const title = cardTitle(kind)
  if (definition === null || title === null) {
    return null
  }
  const note = cardNote(kind)
  return {
    category: definition.category,
    title,
    ...(note === undefined ? {} : { note }),
    actions: definition.actions
  }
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
      // Both spellings are literal calls, so the localization catalog can see each one and a
      // dynamic fallback never hides a key from the runtime catalog (review 11A B1).
      return kind === 'stalled' || kind === 'progress-stalled'
        ? translate('auto.components.steward.steward.decisions.cards.stopStalled', 'Ask it to stop')
        : translate('auto.components.steward.steward.decisions.cards.stop', 'Stop')
    case 'mark-handled':
      return translate(
        'auto.components.steward.steward.decisions.pane.markHandled',
        'Mark as handled'
      )
  }
}

/**
 * The buttons one card offers, in the order the design lists them. Every card kind has the answers
 * §2.4 gives it — including the budget card's single acknowledge, its only consumer (review 11A S6,
 * controller ruling 2026-11-13; §2.4 now says so too). The one thing the table cannot know is
 * whether the card names a run, so the caller passes `hasRun`: an answer that needs a run ("retry
 * once") is not offered on a card without one, because the router would refuse it.
 */
export function cardActions(input: {
  kind: StewardProjectEventKind
  eventId: number
  decisionId?: number
  /** Whether the card names a run; `false` drops the answers that would need one. */
  hasRun: boolean
}): StewardCardAction[] {
  const spec = cardSpecOf(input.kind)
  if (spec === null) {
    return []
  }
  // A card with no run cannot be retried: the router would refuse it with "cannot find the run of
  // card", so the button is not offered. Everything else (acknowledge, give up) works without one.
  const actions =
    input.hasRun === false ? spec.actions.filter((action) => action !== 'retry-once') : spec.actions
  const targetId = `event:${String(input.eventId)}`
  return actions.map((action) => ({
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
 *
 * Bounded by the decisions handed in: the page reads the newest 50, so a card whose decision has
 * fallen out of that window gets no `decisionId`. That is a record-keeping omission, not a broken
 * approval — the router finds the card's plan by its own id and "approve this once" still works.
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

/**
 * 接班会: the ledger's narrative for a person coming back (§6.4, §9).
 *
 * Plain lines rather than a chat surface — M2 has no conversation to continue, and a chat shell with
 * nothing behind it would promise one. The pane renders nothing when `buildBriefing` says there is
 * nothing to report (§7.4: health is silence), and it names a failed anchor read itself rather than
 * leaving that to the page's ledger banner: a rejected read must not look like silence (§7.4).
 */
import { useEffect, useState } from 'react'
import type React from 'react'
import { translate } from '@/i18n/i18n'
import type {
  StewardDecisionView,
  StewardProjectEventView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import type { StewardBudgetBasis } from '../../../../shared/steward-run-list-view-types'
import { buildBriefing, type StewardBriefing } from './steward-briefing'
import {
  foldedLine,
  minutesAgo,
  summarizeDecisions,
  type StewardDecisionLogRow
} from './steward-decisions-log'
import { formatLedgerTime } from './steward-ledger-model'

/**
 * Singular/plural without dynamic keys: both spellings are literal `translate` calls (so the
 * localization catalog can see them) and the count picks one.
 */
function countLine(singular: string, plural: string, count: number): string {
  return count === 1 ? singular : plural
}

function countText(value: number): string {
  return String(value)
}

function lines(briefing: StewardBriefing): string[] {
  const copy: string[] = []
  if (briefing.sessionsStarted > 0) {
    copy.push(
      countLine(
        translate('auto.components.steward.steward.briefing.startedOne', 'One session started'),
        translate(
          'auto.components.steward.steward.briefing.started',
          '{{value0}} sessions started',
          { value0: countText(briefing.sessionsStarted) }
        ),
        briefing.sessionsStarted
      )
    )
  }
  if (briefing.sessionsEnded > 0) {
    copy.push(
      countLine(
        translate('auto.components.steward.steward.briefing.endedOne', 'One session ended'),
        translate('auto.components.steward.steward.briefing.ended', '{{value0}} sessions ended', {
          value0: countText(briefing.sessionsEnded)
        }),
        briefing.sessionsEnded
      )
    )
  }
  if (briefing.launchesFailed > 0) {
    copy.push(
      countLine(
        translate(
          'auto.components.steward.steward.briefing.launchFailedOne',
          'One launch failed before it started'
        ),
        translate(
          'auto.components.steward.steward.briefing.launchFailed',
          '{{value0}} launches failed before they started',
          { value0: countText(briefing.launchesFailed) }
        ),
        briefing.launchesFailed
      )
    )
  }
  if (briefing.decisionsAppeared > 0) {
    copy.push(
      countLine(
        translate(
          'auto.components.steward.steward.briefing.appearedOne',
          'One decision appeared that needs you'
        ),
        translate(
          'auto.components.steward.steward.briefing.appeared',
          '{{value0}} decisions appeared that need you',
          { value0: countText(briefing.decisionsAppeared) }
        ),
        briefing.decisionsAppeared
      )
    )
  }
  if (briefing.waitingDecisions > 0) {
    // §9: a plain count while the list points at the real rows; the briefing is not the queue.
    copy.push(
      briefing.decisionsAppeared === 0
        ? countLine(
            translate(
              'auto.components.steward.steward.briefing.stillWaitingOne',
              'One earlier decision still waits for you'
            ),
            translate(
              'auto.components.steward.steward.briefing.stillWaiting',
              '{{value0}} earlier decisions still wait for you',
              { value0: countText(briefing.waitingDecisions) }
            ),
            briefing.waitingDecisions
          )
        : countLine(
            translate(
              'auto.components.steward.steward.briefing.alsoWaitingOne',
              'One decision is still waiting for you in all'
            ),
            translate(
              'auto.components.steward.steward.briefing.alsoWaiting',
              '{{value0}} decisions are waiting for you in all',
              { value0: countText(briefing.waitingDecisions) }
            ),
            briefing.waitingDecisions
          )
    )
  }
  if (briefing.unpricedEndedRuns > 0) {
    copy.push(
      countLine(
        translate(
          'auto.components.steward.steward.briefing.unpricedOne',
          'One ended session has a budget that settled or will settle at the estimate.'
        ),
        translate(
          'auto.components.steward.steward.briefing.unpriced',
          '{{value0}} ended sessions have budgets that settled or will settle at the estimate.',
          { value0: countText(briefing.unpricedEndedRuns) }
        ),
        briefing.unpricedEndedRuns
      )
    )
  }
  return copy
}

/**
 * §6.4's positioning line, always on screen: the steward advances only while Orca runs, and nothing
 * keeps it going after Orca closes (that is M4). It is the one sentence that keeps a person from
 * expecting work while the app is shut.
 */
/** A stable empty default: an array literal as a default prop breaks referential equality. */
const NO_DECISIONS: readonly StewardDecisionView[] = []

function PositioningNotice({
  decisions,
  now
}: {
  decisions: readonly StewardDecisionView[]
  now: number | null
}): React.JSX.Element {
  const log = summarizeDecisions(decisions, 0)
  const minutes = now === null ? null : minutesAgo(log.latestAt, now)
  const judged =
    log.latestAt === null
      ? translate(
          'auto.components.steward.steward.briefing.neverJudged',
          'The steward has not judged anything yet'
        )
      : minutes === null
        ? // The clock has not settled yet; say nothing rather than "never".
          ''
        : translate(
            'auto.components.steward.steward.briefing.lastJudged',
            'Last judgement {{value0}} minutes ago',
            { value0: String(minutes) }
          )
  return (
    <ul
      role="list"
      aria-label={translate(
        'auto.components.steward.steward.briefing.hintsLabel',
        'About the steward'
      )}
      className="space-y-1"
    >
      <li className="text-xs leading-5 text-muted-foreground">
        {translate(
          'auto.components.steward.steward.briefing.onlyWhileRunning',
          'The steward only moves while Orca runs; closing it stops it (M4).'
        )}
      </li>
      <li className="text-xs leading-5 text-muted-foreground">{judged}</li>
    </ul>
  )
}

/** One narrated judgement (§6.1): what the steward did, when. */
function LogRow({ row }: { row: StewardDecisionLogRow }): React.JSX.Element {
  return (
    <li
      data-steward-log-row={String(row.id)}
      className="flex flex-wrap gap-x-2 text-xs text-muted-foreground"
    >
      <span className="text-foreground">{row.headline}</span>
      <time dateTime={new Date(row.at).toISOString()}>{formatLedgerTime(row.at)}</time>
    </li>
  )
}

export function StewardBriefingPane({
  runs,
  projectEvents,
  pendingRuns,
  pendingProjectEvents,
  lastSeenAt,
  decisions = NO_DECISIONS,
  now,
  anchorReadFailed = false,
  unpricedEndedRuns = 0,
  budgetBasis = null
}: {
  runs: readonly StewardRunView[]
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  /** §2.1: the uncapped pending read — "still waiting" must not be counted from a display window. */
  pendingRuns: readonly StewardRunView[]
  pendingProjectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  /** `null` while the stored anchor is still being read; `0` means this view was never opened. */
  lastSeenAt: number | null
  /** M3 (§6.1): the router's judgements, read oldest first; the pane narrates the newest fifty. */
  decisions?: readonly StewardDecisionView[]
  /** The clock the "N minutes ago" line is read against; read in an effect when the page omits it. */
  now?: number
  /**
   * §7.4: a read failure is a banner, never silence. Silence would be indistinguishable from "nothing
   * happened", which is the one claim this pane must not make without evidence.
   */
  anchorReadFailed?: boolean
  /** §9: ended runs whose budgets settled or will settle at the estimate. */
  unpricedEndedRuns?: number
  /**
   * §9: how the judging host counts the budget, as it recorded in the ledger. `run-count` is the
   * design's stated orcad fallback, and it must be said out loud there; null means nobody recorded
   * one and the pane makes no claim.
   */
  budgetBasis?: StewardBudgetBasis | null
}): React.JSX.Element {
  // Reading the clock during render is impure; the first effect is enough for a "minutes ago" line.
  const [fallbackNow, setFallbackNow] = useState<number | null>(null)
  useEffect(() => {
    if (now === undefined) {
      setFallbackNow(Date.now())
    }
  }, [now, decisions])
  const positioning = <PositioningNotice decisions={decisions} now={now ?? fallbackNow} />
  /**
   * §9: the basis is a standing fact, like the positioning line — the orcad form has no transcript
   * scanner, so its day is counted in runs and the dollar caps never apply. Said on every path,
   * including silence, because a person reading the caps in settings needs to know they are idle.
   */
  const standing = (
    <>
      {budgetBasis === 'run-count' ? (
        <p
          data-steward-budget-basis="run-count"
          className="text-xs leading-5 text-muted-foreground"
        >
          {translate(
            'auto.components.steward.steward.briefing.budgetBasisRunCount',
            'This host cannot read session costs: each session is booked at its planned estimate, and the day is counted in runs.'
          )}
        </p>
      ) : null}
      {positioning}
    </>
  )
  // §7.4: a failed read is named. It must win over the pending guard below, or a rejected read would
  // be indistinguishable from "nothing happened" — the one claim this pane must not make without
  // evidence. (The page also holds the body back until the read settles.)
  if (anchorReadFailed) {
    return (
      <div className="flex flex-col gap-2 px-6 py-4">
        <p role="alert" className="text-xs text-destructive">
          {translate(
            'auto.components.steward.steward.briefing.anchorFailed',
            'The briefing could not be read.'
          )}
        </p>
        {standing}
      </div>
    )
  }
  // Reading the anchor is not the same as having none: claiming "never opened" while the answer is
  // still in flight would be the one wrong sentence in this pane.
  if (lastSeenAt === null) {
    return <div className="px-6 py-4">{standing}</div>
  }
  const briefing = buildBriefing(
    { runs, projectEvents, pendingRuns, pendingProjectEvents, unpricedEndedRuns },
    lastSeenAt
  )
  const log = summarizeDecisions(decisions, lastSeenAt)
  const folded = foldedLine(log.folded)
  if (briefing === null && log.rows.length === 0 && folded === null) {
    // §7.4: health is silence, but the positioning line is always on screen.
    return <div className="px-6 py-4">{standing}</div>
  }
  const heading =
    briefing === null || briefing.firstVisit
      ? translate(
          'auto.components.steward.steward.briefing.headingFirstVisit',
          'The ledger already holds this'
        )
      : translate('auto.components.steward.steward.briefing.heading', 'Since you last looked')

  return (
    <section
      aria-label={translate(
        'auto.components.steward.steward.briefing.label',
        'What happened while you were away'
      )}
      className="flex min-h-0 flex-1 flex-col gap-2 px-6 py-4"
    >
      <h2 className="text-sm font-semibold">{heading}</h2>
      <ul role="list" className="space-y-1">
        {(briefing === null ? [] : lines(briefing)).map((line) => (
          <li key={line} className="text-xs leading-5 text-muted-foreground">
            {line}
          </li>
        ))}
      </ul>
      {log.rows.length === 0 && folded === null ? null : (
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {translate('auto.components.steward.steward.briefing.logHeading', 'What the steward did')}
        </h3>
      )}
      <ul role="list" className="space-y-1">
        {log.rows.map((row) => (
          <LogRow key={row.id} row={row} />
        ))}
        {folded === null ? null : (
          <li data-steward-log-folded="true" className="text-xs leading-5 text-muted-foreground">
            {folded}
          </li>
        )}
      </ul>
      {standing}
    </section>
  )
}

/**
 * 接班会: the ledger's narrative for a person coming back (§6.4, §9).
 *
 * Plain lines rather than a chat surface — M2 has no conversation to continue, and a chat shell with
 * nothing behind it would promise one. The pane renders nothing when `buildBriefing` says there is
 * nothing to report (§7.4: health is silence), and it names a failed anchor read itself rather than
 * leaving that to the page's ledger banner: a rejected read must not look like silence (§7.4).
 */
import type React from 'react'
import { translate } from '@/i18n/i18n'
import type { StewardProjectEventView, StewardRunView } from '../../../../shared/steward-view-types'
import { buildBriefing, type StewardBriefing } from './steward-briefing'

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
  return copy
}

export function StewardBriefingPane({
  runs,
  projectEvents,
  pendingRuns,
  pendingProjectEvents,
  lastSeenAt,
  anchorReadFailed = false
}: {
  runs: readonly StewardRunView[]
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  /** §2.1: the uncapped pending read — "still waiting" must not be counted from a display window. */
  pendingRuns: readonly StewardRunView[]
  pendingProjectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  /** `null` while the stored anchor is still being read; `0` means this view was never opened. */
  lastSeenAt: number | null
  /**
   * §7.4: a read failure is a banner, never silence. Silence would be indistinguishable from "nothing
   * happened", which is the one claim this pane must not make without evidence.
   */
  anchorReadFailed?: boolean
}): React.JSX.Element | null {
  // §7.4: a failed read is named. It must win over the pending guard below, or a rejected read would
  // be indistinguishable from "nothing happened" — the one claim this pane must not make without
  // evidence. (The page also holds the body back until the read settles.)
  if (anchorReadFailed) {
    return (
      <p role="alert" className="px-6 py-4 text-xs text-destructive">
        {translate(
          'auto.components.steward.steward.briefing.anchorFailed',
          'The briefing could not be read.'
        )}
      </p>
    )
  }
  // Reading the anchor is not the same as having none: claiming "never opened" while the answer is
  // still in flight would be the one wrong sentence in this pane.
  if (lastSeenAt === null) {
    return null
  }
  const briefing = buildBriefing(
    { runs, projectEvents, pendingRuns, pendingProjectEvents },
    lastSeenAt
  )
  if (briefing === null) {
    return null
  }
  const heading = briefing.firstVisit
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
        {lines(briefing).map((line) => (
          <li key={line} className="text-xs leading-5 text-muted-foreground">
            {line}
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * The steward's system notification (§6.5, §12.1).
 *
 * The discipline is the product here, not the copy: only a decision is push-worthy, never a session
 * that merely changed state, and the body is one line — which thing needs a person, one clause of
 * context, where to answer — under 100 words. Detail stays in the view.
 *
 * Identity is the decision itself (`steward-decision:run:<id>` / `:event:<id>`), so the same decision
 * announced once is never announced again, while a second decision gets its own banner.
 */
import type {
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'
import { buildDecisions, type StewardDecisionItem } from './steward-decisions-model'
import { projectEventDetail } from './steward-history-copy'
import { exitReasonLabel } from './steward-ledger-model'

/** The notification text the renderer composes; main clamps it again at delivery. */
export type StewardNotice = { title: string; body: string }

export type StewardDecisionSummary = {
  /** `steward-decision:<decisions-model key>`, e.g. `steward-decision:run:abc`. */
  key: string
  kind: 'needs-human' | 'launch-failed'
  /** Newest-first order, the same one the decisions list uses. */
  at: number
  projectName: string
  /** One clause of context: how the session ended, or why the launch failed. */
  context: string
}

/** Everything waiting on a person right now, newest first. Empty means nothing is push-worthy. */
export function collectStewardDecisions(
  projects: readonly StewardProjectView[],
  runs: readonly StewardRunView[],
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>> = {}
): StewardDecisionSummary[] {
  return buildDecisions(projects, runs, projectEvents).pending.map((item) => ({
    key: `steward-decision:${item.key}`,
    kind: item.source === 'run' ? 'needs-human' : 'launch-failed',
    at: item.at,
    projectName: item.projectName,
    context: decisionContext(item)
  }))
}

/**
 * `null` when nothing waits: an empty notice is worse than no notice.
 *
 * `decisions` is what is *new* (they pick the "Newest"); `totalCount` is everything still waiting,
 * because the banner describes the queue the person will find when they open it — not the slice of
 * it this read happened to notice.
 */
export function buildStewardDecisionNotification(
  decisions: readonly StewardDecisionSummary[],
  totalCount: number
): StewardNotice | null {
  const newest = decisions[0]
  if (newest === undefined) {
    return null
  }
  const title =
    totalCount === 1
      ? translate('auto.components.steward.steward.notify.titleOne', 'A decision needs you')
      : translate(
          'auto.components.steward.steward.notify.titleMany',
          '{{value0}} decisions need you',
          { value0: String(totalCount) }
        )
  // The clause only describes the thing; the destination is appended once, below.
  const one =
    newest.kind === 'launch-failed'
      ? translate(
          'auto.components.steward.steward.notify.launchFailed',
          'A launch failed in {{value0}} ({{value1}}).',
          { value0: newest.projectName, value1: newest.context }
        )
      : translate(
          'auto.components.steward.steward.notify.sessionStopped',
          'A session in {{value0}} stopped for a person ({{value1}}).',
          { value0: newest.projectName, value1: newest.context }
        )
  const where = translate(
    'auto.components.steward.steward.notify.where',
    'Open Steward → Needs your call to answer.'
  )
  const body =
    totalCount === 1
      ? `${one} ${where}`
      : translate(
          'auto.components.steward.steward.notify.many',
          '{{value0}} decisions are waiting for you. Newest: {{value1}} {{value2}}',
          { value0: String(totalCount), value1: one, value2: where }
        )
  return { title, body }
}

function decisionContext(item: StewardDecisionItem): string {
  return item.source === 'run' ? exitReasonLabel(item.run.exit) : projectEventDetail(item.event)
}

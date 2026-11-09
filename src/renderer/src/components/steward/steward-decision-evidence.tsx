/**
 * The evidence behind one decision, rendered when its card is expanded.
 *
 * A blocked run shows how it ended and what its newest events were — read without the payload
 * opt-in, so no prompt or environment can appear here (D-M2-4). A failed launch shows its own
 * `{reason, cause}` in words, which is the whole payload it ever had.
 */
import type React from 'react'
import { translate } from '@/i18n/i18n'
import type {
  StewardEventView,
  StewardProjectEventView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import {
  decisionRunAnchor,
  runEventKindLabel,
  type StewardDecisionItem
} from './steward-decisions-model'
import { projectEventDetail } from './steward-history-copy'
import { exitReasonLabel, formatLedgerTime } from './steward-ledger-model'

/** How many of a session's newest events the evidence block lists; the ledger keeps all of them. */
const RECENT_EVENT_LIMIT = 5

export function DecisionEvidence({
  item,
  events,
  eventsFailed
}: {
  item: StewardDecisionItem
  /** The session's newest events, once the opt-in-free read has answered. */
  events?: readonly StewardEventView[]
  eventsFailed: boolean
}): React.JSX.Element {
  return (
    <div className="mt-2 space-y-1.5 rounded-md bg-muted/40 px-2 py-1.5 text-xs">
      <dl className="space-y-0.5">
        {item.source === 'run' ? (
          <RunEvidence run={item.run} />
        ) : (
          <EventEvidence event={item.event} />
        )}
      </dl>
      {item.source !== 'run' ? null : (
        <div className="space-y-0.5">
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            {translate(
              'auto.components.steward.steward.decisions.pane.recentEvents',
              'Recent events'
            )}
          </p>
          {eventsFailed ? (
            <p className="text-muted-foreground">
              {translate(
                'auto.components.steward.steward.decisions.pane.eventsFailed',
                'This session’s events could not be read.'
              )}
            </p>
          ) : (
            <RecentEvents events={events} />
          )}
        </div>
      )}
    </div>
  )
}

function RunEvidence({ run }: { run: StewardRunView }): React.JSX.Element {
  return (
    <>
      <EvidenceRow
        label={translate('auto.components.steward.steward.decisions.pane.folder', 'Folder')}
        value={decisionRunAnchor(run)}
      />
      <EvidenceRow
        label={translate('auto.components.steward.steward.decisions.pane.started', 'Started')}
        value={formatLedgerTime(run.startedAt)}
      />
      <EvidenceRow
        label={translate('auto.components.steward.steward.decisions.pane.ended', 'Ended')}
        value={
          run.endedAt === null
            ? translate('auto.components.steward.steward.decisions.pane.noEnd', 'No end recorded')
            : formatLedgerTime(run.endedAt)
        }
      />
      <EvidenceRow
        label={translate('auto.components.steward.steward.decisions.pane.exit', 'Exit')}
        value={exitReasonLabel(run.exit)}
      />
    </>
  )
}

function EventEvidence({ event }: { event: StewardProjectEventView }): React.JSX.Element {
  return (
    <>
      <EvidenceRow
        label={translate('auto.components.steward.steward.decisions.pane.reason', 'Reason')}
        value={projectEventDetail(event)}
      />
      <EvidenceRow
        label={translate('auto.components.steward.steward.decisions.pane.recorded', 'Recorded')}
        value={formatLedgerTime(event.at)}
      />
    </>
  )
}

function EvidenceRow({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="flex flex-wrap gap-x-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all">{value}</dd>
    </div>
  )
}

function RecentEvents({
  events
}: {
  events: readonly StewardEventView[] | undefined
}): React.JSX.Element | null {
  // Still reading: the block stays out rather than claiming the session had no events.
  if (events === undefined) {
    return null
  }
  if (events.length === 0) {
    return (
      <p className="text-muted-foreground">
        {translate(
          'auto.components.steward.steward.decisions.pane.noEvents',
          'No events recorded.'
        )}
      </p>
    )
  }
  // The ledger hands events back oldest first; the evidence wants the newest few.
  const newest = events.slice(-RECENT_EVENT_LIMIT).toReversed()
  return (
    <ul role="list" className="space-y-0.5">
      {newest.map((event) => (
        <li key={event.id} className="flex flex-wrap gap-x-2 text-muted-foreground">
          <span>{runEventKindLabel(event.kind)}</span>
          <time dateTime={new Date(event.at).toISOString()}>{formatLedgerTime(event.at)}</time>
        </li>
      ))}
    </ul>
  )
}

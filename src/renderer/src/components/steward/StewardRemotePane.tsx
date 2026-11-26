/**
 * The steward that lives on another machine (M4 §6.4): read-only, plus answering the cards the
 * remote instance escalated.
 *
 * This is emphatically *not* a second window onto this machine's steward. That one keeps running and
 * keeps dispatching while this pane is open, so the pane says whose data it is and that the other
 * instance dispatches on its own — the two must never read as one ledger.
 *
 * Every read is a full window (`limit` clamps on the host); rows are merged by key so a transient
 * truncation never makes a row vanish. There is no cross-environment change feed, so the pane polls
 * and says so.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type React from 'react'
import { translate } from '@/i18n/i18n'
import type {
  StewardRemoteDecision,
  StewardRemoteOutcome,
  StewardRemoteSummary
} from '../../../../shared/steward-remote-types'
import type { HumanAction } from '../../../../shared/steward-m3-types'
import type { StewardRemoteFailureReason } from '../../../../shared/steward-view-types'
import { formatLedgerTime } from './steward-ledger-model'
import {
  isRemoteDecision,
  isRemoteOutcome,
  mergeRemoteRows,
  narrowRemoteRows,
  narrowRemoteSummary,
  remoteCardActions,
  remoteDecisionActions
} from './steward-remote-model'

export const REMOTE_POLL_MS = 5_000

export type StewardRemotePaneProps = {
  environmentId: string
  environmentName: string
}

type Snapshot = {
  summary: StewardRemoteSummary | null
  decisions: StewardRemoteDecision[]
  outcomes: StewardRemoteOutcome[]
}

const EMPTY: Snapshot = { summary: null, decisions: [], outcomes: [] }

/** One sentence per reason, so "unreachable" and "not allowed" never look alike. */
function reasonText(reason: StewardRemoteFailureReason): string {
  switch (reason) {
    case 'forbidden':
      return translate(
        'auto.components.steward.steward.remote.forbidden',
        'This machine is paired with that Orca, but was not granted steward access. Pair it again to grant it.'
      )
    case 'no-steward':
      return translate(
        'auto.components.steward.steward.remote.noSteward',
        'That Orca is reachable but has no steward running.'
      )
    case 'unknown-environment':
      return translate(
        'auto.components.steward.steward.remote.unknownEnvironment',
        'That environment is no longer known to this machine.'
      )
    case 'unreachable':
      return translate(
        'auto.components.steward.steward.remote.unreachable',
        'The steward instance on that machine cannot be reached.'
      )
  }
}

export function StewardRemotePane({
  environmentId,
  environmentName
}: StewardRemotePaneProps): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY)
  const [failure, setFailure] = useState<StewardRemoteFailureReason | null>(null)
  const [answerError, setAnswerError] = useState<string | null>(null)
  // One feedback field per card, exactly as the desktop keeps it: only a redo reads it.
  const [feedback, setFeedback] = useState<Readonly<Record<string, string>>>({})
  const [loaded, setLoaded] = useState(false)
  // §8.2: whether a recorded pause is still on is this client's question — the host records the
  // deadline, not a verdict — so the comparison runs on a reading of this machine's clock, refreshed
  // with every poll.
  const [now, setNow] = useState(() => Date.now())
  const generation = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const mine = ++generation.current
    const read = (
      method: 'steward.read.summary' | 'steward.read.decisions' | 'steward.read.outcomes'
    ): Promise<unknown> =>
      window.api.steward.remoteRead({ environmentId, method }).then((answer) => {
        return answer.reachable ? answer.result : answer.reason
      })
    try {
      const [summary, decisions, outcomes] = await Promise.all([
        read('steward.read.summary'),
        read('steward.read.decisions'),
        read('steward.read.outcomes')
      ])
      if (mine !== generation.current) {
        return
      }
      setNow(Date.now())
      const reason = [summary, decisions, outcomes].find(
        (value): value is StewardRemoteFailureReason => typeof value === 'string'
      )
      setLoaded(true)
      if (reason !== undefined) {
        setFailure(reason)
        return
      }
      setFailure(null)
      setSnapshot((previous) => ({
        summary: narrowRemoteSummary(summary),
        decisions: mergeRemoteRows(
          previous.decisions,
          narrowRemoteRows(decisions, isRemoteDecision) ?? [],
          (row) => row.decisionRef
        ),
        outcomes: mergeRemoteRows(
          previous.outcomes,
          narrowRemoteRows(outcomes, isRemoteOutcome) ?? [],
          (row) => row.ref
        )
      }))
    } catch {
      if (mine === generation.current) {
        setLoaded(true)
        setFailure('unreachable')
      }
    }
  }, [environmentId])

  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), REMOTE_POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  const pending = useMemo(
    () => snapshot.decisions.filter((row) => row.stage === 'pending'),
    [snapshot.decisions]
  )

  const answer = useCallback(
    (action: HumanAction, targetId: string, reason?: string): void => {
      setAnswerError(null)
      void window.api.steward
        .remoteAnswer({
          environmentId,
          action,
          targetId,
          ...(reason === undefined || reason === '' ? {} : { feedback: reason })
        })
        .then((result) => {
          if (!result.ok) {
            // Never written locally: the remote card's id means nothing on this machine.
            setAnswerError(
              result.delivered
                ? translate(
                    'auto.components.steward.steward.remote.answerRefused',
                    'That instance refused the answer.'
                  )
                : translate(
                    'auto.components.steward.steward.remote.answerUndelivered',
                    'The answer did not arrive. It is not recorded here; try again.'
                  )
            )
            return
          }
          void load()
        })
        .catch(() => {
          setAnswerError(
            translate(
              'auto.components.steward.steward.remote.answerUndelivered',
              'The answer did not arrive. It is not recorded here; try again.'
            )
          )
        })
    },
    [environmentId, load]
  )

  return (
    <section data-steward-remote-pane={environmentId} className="px-6 py-4">
      <header className="flex flex-wrap items-baseline gap-x-2">
        <h2 className="text-sm font-medium">
          {translate(
            'auto.components.steward.steward.remote.heading',
            'Steward on another machine'
          )}
        </h2>
        <span className="text-xs text-muted-foreground">{environmentName}</span>
      </header>
      <p
        data-steward-remote-independent=""
        className="mt-1 text-xs leading-5 text-muted-foreground"
      >
        {translate(
          'auto.components.steward.steward.remote.independent',
          'That instance dispatches and keeps its own ledger. This Orca still runs its own steward.'
        )}
      </p>
      {failure !== null ? (
        <p role="alert" className="mt-3 text-sm">
          {reasonText(failure)}
        </p>
      ) : null}
      {failure === null && !loaded ? (
        <p role="status" aria-busy className="mt-3 text-sm text-muted-foreground">
          {translate('auto.components.steward.steward.remote.reading', 'Reading that instance…')}
        </p>
      ) : null}
      {failure === null && loaded && snapshot.summary !== null ? (
        <>
          <dl
            data-steward-remote-summary=""
            className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-sm"
          >
            <div className="flex gap-1">
              <dt className="text-muted-foreground">
                {translate('auto.components.steward.steward.remote.projects', 'Projects')}
              </dt>
              <dd>{snapshot.summary.projects}</dd>
            </div>
            <div className="flex gap-1">
              <dt className="text-muted-foreground">
                {translate('auto.components.steward.steward.remote.openRuns', 'Sessions open')}
              </dt>
              <dd>{snapshot.summary.openRuns}</dd>
            </div>
            <div className="flex gap-1">
              <dt className="text-muted-foreground">
                {translate('auto.components.steward.steward.remote.pendingCards', 'Cards waiting')}
              </dt>
              <dd>{snapshot.summary.pendingCards}</dd>
            </div>
          </dl>
          {snapshot.summary.unpricedEndedRuns !== null && snapshot.summary.unpricedEndedRuns > 0 ? (
            // §9: the same sentence the local briefing prints, because it is the same fact — a
            // remote reader must not take an estimate for settled money.
            <p
              data-steward-remote-unpriced=""
              className="mt-2 text-xs leading-5 text-muted-foreground"
            >
              {snapshot.summary.unpricedEndedRuns === 1
                ? translate(
                    'auto.components.steward.steward.briefing.unpricedOne',
                    'One ended session has a budget that settled or will settle at the estimate.'
                  )
                : translate(
                    'auto.components.steward.steward.briefing.unpriced',
                    '{{value0}} ended sessions have budgets that settled or will settle at the estimate.',
                    { value0: String(snapshot.summary.unpricedEndedRuns) }
                  )}
            </p>
          ) : null}
          {snapshot.summary.globalPausedUntil !== null &&
          snapshot.summary.globalPausedUntil > now ? (
            // §8.2: a paused host dispatches nothing. Saying so here — with the deadline this
            // client's own clock reads — keeps a stalled steward from looking like a working one.
            <p
              data-steward-remote-paused=""
              className="mt-2 text-xs leading-5 text-muted-foreground"
            >
              {translate(
                'auto.components.steward.steward.remote.pausedUntil',
                'That instance is paused until {{value0}}.',
                { value0: formatLedgerTime(snapshot.summary.globalPausedUntil) }
              )}
            </p>
          ) : null}
          {snapshot.summary.budgetBasis === 'run-count' ? (
            <p
              data-steward-budget-basis="run-count"
              className="mt-2 text-xs leading-5 text-muted-foreground"
            >
              {translate(
                'auto.components.steward.steward.briefing.budgetBasisRunCount',
                'This host cannot read session costs: each session is booked at its planned estimate, and the day is counted in runs.'
              )}
            </p>
          ) : null}
        </>
      ) : null}
      {answerError !== null ? (
        <p role="alert" className="mt-3 text-sm">
          {answerError}
        </p>
      ) : null}
      {pending.length > 0 ? (
        <ul className="mt-4 space-y-2">
          {pending.map((row) => (
            <li key={row.decisionRef} data-steward-remote-decision={row.decisionRef}>
              <p className="text-sm">{row.reason}</p>
              <div className="mt-1 flex gap-2">
                {remoteDecisionActions(row.stage).map((action) => (
                  <button
                    key={action}
                    type="button"
                    className="text-xs underline"
                    onClick={() => answer(action, row.targetId)}
                  >
                    {action === 'approve-dispatch-once'
                      ? translate(
                          'auto.components.steward.steward.decisions.cards.approveOnce',
                          'Approve this one dispatch'
                        )
                      : translate(
                          'auto.components.steward.steward.decisions.cards.reject',
                          'Reject'
                        )}
                  </button>
                ))}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {snapshot.outcomes.length > 0 ? (
        <ul data-steward-remote-outcomes="" className="mt-4 space-y-2">
          {snapshot.outcomes.map((row) => {
            // A decision card is answered in the list above, where the rule's reason sits beside
            // the buttons; the same two answers here would ask twice, once without the reason.
            const actions = row.cardKind === 'decision-pending' ? [] : remoteCardActions(row)
            return (
              <li
                key={row.ref}
                className="text-sm"
                data-steward-remote-outcome={row.ref}
                data-state={row.state}
              >
                {row.label}
                {actions.length > 0 ? (
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    {actions.some((action) => action.takesFeedback === true) ? (
                      <input
                        type="text"
                        data-steward-remote-feedback=""
                        value={feedback[row.ref] ?? ''}
                        placeholder={translate(
                          'auto.components.steward.steward.decisions.pane.feedbackPlaceholder',
                          'Feedback for the retry'
                        )}
                        onChange={(event) =>
                          setFeedback((previous) => ({
                            ...previous,
                            [row.ref]: event.target.value
                          }))
                        }
                        className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-transparent px-2 text-xs"
                      />
                    ) : null}
                    {actions.map((action) => (
                      <button
                        key={action.action}
                        type="button"
                        className="text-xs underline"
                        onClick={() => answer(action.action, action.targetId, feedback[row.ref])}
                      >
                        {action.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </section>
  )
}

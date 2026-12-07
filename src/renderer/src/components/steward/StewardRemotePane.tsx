/**
 * The steward that lives on another machine (M4 §6.4): read-only, plus answering the cards the
 * remote instance escalated.
 *
 * This is emphatically *not* a second window onto this machine's steward. That one keeps running and
 * keeps dispatching while this pane is open, so the pane says whose data it is and that the other
 * instance dispatches on its own — the two must never read as one ledger.
 *
 * Every read is a full window (`limit` clamps on the host); rows are merged by key so a transient
 * truncation never makes a row vanish. Reads follow the host's change feed when it has one and the
 * clock when it does not (see `use-remote-steward`).
 */
import { useCallback, useMemo, useRef, useState } from 'react'
import type React from 'react'
import { translate } from '@/i18n/i18n'
import type { HumanAction } from '../../../../shared/steward-m3-types'
import type { StewardRemoteControlArg } from '../../../../shared/steward-remote-types'
import type { StewardRemoteFailureReason } from '../../../../shared/steward-view-types'
import { formatLedgerTime } from './steward-ledger-model'
import { nextLocalMidnight, remoteCardActions, remoteDecisionActions } from './steward-remote-model'
import { remoteOutcomeLabel } from './steward-outcome-labels'
import { StewardRemoteProjects } from './steward-remote-projects'
import { useRemoteSteward } from './use-remote-steward'

export { REMOTE_POLL_MS } from './use-remote-steward'

export type StewardRemotePaneProps = {
  environmentId: string
  environmentName: string
}

/** The design system's focus ring (see `ui/button.tsx`), for this pane's raw text buttons. */
const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'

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
    case 'invalid-response':
      return translate(
        'auto.components.steward.steward.remote.invalidResponse',
        'That Orca answered with data this build cannot read; the two instances may be on different Orca versions.'
      )
  }
}

export function StewardRemotePane({
  environmentId,
  environmentName
}: StewardRemotePaneProps): React.JSX.Element {
  const { snapshot, failure, loaded, now, reload, markAnswered } = useRemoteSteward(environmentId)
  // Per-instance state: a source switch remounts this pane (the page keys it by source), so these
  // never outlive the instance they were written for — and a late answer/control result from the
  // old instance lands in unmounted state. The ref below still guards that landing for renders
  // that change `environmentId` in place (the pane's own tests).
  const [answerError, setAnswerError] = useState<string | null>(null)
  // Written during render: an answer's callbacks outlive a source switch and must judge themselves
  // against the live source, not the one their render closed over.
  const activeEnvironmentId = useRef(environmentId)
  activeEnvironmentId.current = environmentId
  // One feedback field per card, exactly as the desktop keeps it: only a redo reads it.
  const [feedback, setFeedback] = useState<Readonly<Record<string, string>>>({})

  const pending = useMemo(
    () => snapshot.decisions.filter((row) => row.stage === 'pending'),
    [snapshot.decisions]
  )
  // The cards the decision list above actually renders buttons for. A card is delegated there only
  // when its decision is still pending: a hand-off card (a full-access project held for approval)
  // belongs to a decision the router already applied, and the list shows no row for it — delegating
  // anyway would leave the question with no buttons anywhere (Codex #7).
  const listed = useMemo(() => new Set(pending.map((row) => row.targetId)), [pending])
  // §8.2's pause line and the control that clears it are judged against the same clock.
  const pausedNow =
    snapshot.summary !== null &&
    snapshot.summary.globalPausedUntil !== null &&
    snapshot.summary.globalPausedUntil > now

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
            // A message is this pane's own state, so it is this pane that has to keep the old
            // host's failure off the new host's header. (`markAnswered` and `reload` refuse a stale
            // source themselves — they are the read path's single gate.)
            if (activeEnvironmentId.current === environmentId) {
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
            }
            return
          }
          // The host confirmed this answer: record it on the row now. Waiting for a read is not
          // enough — over the window's quota the projection puts unanswered cards first, so a card
          // just answered is in none of the later reads, and the merge would keep its stale
          // still-waiting row on screen forever.
          markAnswered(targetId)
          reload()
        })
        .catch(() => {
          if (activeEnvironmentId.current === environmentId) {
            setAnswerError(
              translate(
                'auto.components.steward.steward.remote.answerUndelivered',
                'The answer did not arrive. It is not recorded here; try again.'
              )
            )
          }
        })
    },
    [environmentId, reload, markAnswered]
  )

  // §8.2's pause/resume — the instance's, or one project's — sent to that instance's steward. The
  // guard is the same as the answer's: a panel-local message is written only while the source it was
  // asked for is still the one shown.
  const control = useCallback(
    (arg: StewardRemoteControlArg): void => {
      setAnswerError(null)
      void window.api.steward
        .remoteControl({ environmentId, arg })
        .then((result) => {
          if (!result.ok) {
            if (activeEnvironmentId.current === environmentId) {
              setAnswerError(
                result.reason !== undefined
                  ? reasonText(result.reason)
                  : result.delivered
                    ? // Delivered and refused: retrying the same action will not help, so the
                      // sentence must not offer a retry the instance already declined.
                      translate(
                        'auto.components.steward.steward.remote.controlRefused',
                        'That instance refused the control action.'
                      )
                    : translate(
                        'auto.components.steward.steward.remote.controlFailed',
                        'The control action did not arrive. Try again.'
                      )
              )
            }
            return
          }
          reload()
        })
        .catch(() => {
          if (activeEnvironmentId.current === environmentId) {
            setAnswerError(
              translate(
                'auto.components.steward.steward.remote.controlFailed',
                'The control action did not arrive. Try again.'
              )
            )
          }
        })
    },
    [environmentId, reload]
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
          {/* §8.2 C-M4-23: the same one-click control the local steward's briefing offers. A
              pairing without `steward-admin` refuses it, and that refusal is worded, not hidden. */}
          <p className="mt-2 text-xs">
            {pausedNow ? (
              <button
                type="button"
                data-steward-remote-resume=""
                className={`underline ${FOCUS_RING}`}
                onClick={() => control({ action: 'resume-global' })}
              >
                {translate('auto.components.steward.steward.remote.resumeNow', 'Resume it now')}
              </button>
            ) : (
              <button
                type="button"
                data-steward-remote-pause=""
                className={`underline ${FOCUS_RING}`}
                onClick={() =>
                  control({ action: 'pause-global', until: nextLocalMidnight(Date.now()) })
                }
              >
                {translate(
                  'auto.components.steward.steward.remote.pauseUntilTomorrow',
                  'Pause it until tomorrow'
                )}
              </button>
            )}
          </p>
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
      {failure === null ? (
        // §6.4's third control family: one project at a time, worded by `steward-remote-projects`.
        <StewardRemoteProjects projects={snapshot.projects} control={control} />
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
                    className={`text-xs underline ${FOCUS_RING}`}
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
            // the buttons — but only while that list has a pending row for this very card. A
            // hand-off card's decision is already applied, so with no row above, the card keeps
            // its own answers or the approval could never be given.
            const actions =
              row.cardKind === 'decision-pending' && listed.has(row.targetId ?? '')
                ? []
                : remoteCardActions(row)
            return (
              <li
                key={row.ref}
                className="text-sm"
                data-steward-remote-outcome={row.ref}
                data-state={row.state}
              >
                {remoteOutcomeLabel(row)}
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
                        className={`h-7 min-w-0 flex-1 rounded-sm border border-border bg-transparent px-2 text-xs ${FOCUS_RING}`}
                      />
                    ) : null}
                    {actions.map((action) => (
                      <button
                        key={action.action}
                        type="button"
                        className={`text-xs underline ${FOCUS_RING}`}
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

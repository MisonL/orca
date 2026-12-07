import { useEffect, useMemo, useState } from 'react'
import type React from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type {
  StewardDecisionView,
  StewardEventView,
  StewardHumanActionArgs,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import { DecisionEvidence } from './steward-decision-evidence'
import { cardSpecOf, type StewardCardAction } from './steward-decisions-cards'
import {
  answersWithMarker,
  buildDecisions,
  chipClass,
  decisionRunAnchor,
  decisionTime,
  decisionTitle,
  type StewardDecisionItem,
  type StewardRunDecision
} from './steward-decisions-model'
import { formatLedgerTime } from './steward-ledger-model'
import { StewardDecisionsEmptyState } from './steward-states'
import { answerFailureMessage, type StewardViewErrorCode } from './steward-decisions-answer-copy'

const NOTHING_EXPANDED: ReadonlySet<string> = new Set()
const NO_SESSION_EVENTS: ReadonlyMap<string, readonly StewardEventView[]> = new Map()
/** A stable empty default: an array literal as a default prop breaks referential equality. */
const NO_DECISIONS: readonly StewardDecisionView[] = []

/**
 * 待你拍板 (§7.5, §2.4): every run the ledger stopped for a person, every launch that failed before
 * it became a run, and the six M3 escalations. The two M2 categories answer through the marker;
 * the M3 cards answer through the router, each with the real consumer §2.4 gives that card.
 *
 * The evidence behind a card is deliberately fetched on expand, and never with the payload opt-in:
 * a run's prompt is the sensitive part of its history, and this pane only needs what happened.
 */
export function StewardDecisionsPane({
  projects,
  runs,
  projectEvents,
  decisions = NO_DECISIONS,
  highlightFirst = false,
  onChanged
}: {
  projects: readonly StewardProjectView[]
  runs: readonly StewardRunView[]
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  /** M3 (R11-6): the router's decisions, so a card can carry the `decisionId` its answer names. */
  decisions?: readonly StewardDecisionView[]
  /**
   * §6.5: a notification or badge click lands "on the top decision", which is a position on screen —
   * the first row, not a deep link (M2 has no stable route id yet).
   */
  highlightFirst?: boolean
  /** Re-read the ledger after a write. The main process pushes the same change for other windows. */
  onChanged: () => void
}): React.JSX.Element {
  const built = useMemo(
    () => buildDecisions(projects, runs, projectEvents, decisions),
    [projects, runs, projectEvents, decisions]
  )
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(NOTHING_EXPANDED)
  const [showHandled, setShowHandled] = useState(false)
  const [answering, setAnswering] = useState<string | null>(null)
  const [error, setError] = useState<StewardViewErrorCode | null>(null)
  const [feedback, setFeedback] = useState<Readonly<Record<string, string>>>({})
  const [sessionEvents, setSessionEvents] =
    useState<ReadonlyMap<string, readonly StewardEventView[]>>(NO_SESSION_EVENTS)
  const [eventsMissing, setEventsMissing] = useState<ReadonlySet<string>>(NOTHING_EXPANDED)
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const newestPendingKey = built.pending[0]?.key ?? null

  // Why a key rather than a boolean: a later refresh must not silently re-highlight a different row,
  // and once the person interacts (or the row is answered away) the mark is gone.
  useEffect(() => {
    if (!highlightFirst || newestPendingKey === null) {
      return
    }
    setFocusedKey(newestPendingKey)
    const row = document.querySelector(
      `[data-steward-decision-key="${CSS.escape(newestPendingKey)}"]`
    )
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [highlightFirst, newestPendingKey])

  // A signature, not the array identity: the hook hands back fresh arrays on every read, but only an
  // opened card that has no events yet needs the read repeated.
  const expandedRunIds = [...built.pending, ...built.handled]
    .filter((item): item is StewardRunDecision => item.source === 'run' && expanded.has(item.key))
    .map((item) => item.run.id)
  const expandedRunsSignature = expandedRunIds.join('|')

  useEffect(() => {
    const wanted = expandedRunsSignature === '' ? [] : expandedRunsSignature.split('|')
    const missing = wanted.filter((id) => !sessionEvents.has(id) && !eventsMissing.has(id))
    if (missing.length === 0) {
      return
    }
    let cancelled = false
    void Promise.all(
      missing.map(async (runId) => [runId, await window.api.steward.getRun({ runId })] as const)
    ).then((results) => {
      if (cancelled) {
        return
      }
      setSessionEvents((current) => {
        const next = new Map(current)
        for (const [runId, result] of results) {
          if (!('error' in result)) {
            next.set(runId, result.events)
          }
        }
        return next
      })
      // A failed read is named per card, never left as a blank line claiming there was nothing.
      setEventsMissing((current) => {
        const next = new Set(current)
        for (const [runId, result] of results) {
          if ('error' in result) {
            next.add(runId)
          }
        }
        return next
      })
    })
    return () => {
      cancelled = true
    }
  }, [expandedRunsSignature, sessionEvents, eventsMissing])

  const toggle = (key: string): void => {
    setFocusedKey(null)
    setExpanded((current) => {
      const next = new Set(current)
      if (!next.delete(key)) {
        next.add(key)
      }
      return next
    })
  }

  /** M2's marker. Only a run or a failed launch may use it (R11-5). */
  const answer = async (item: StewardDecisionItem, handled: boolean): Promise<void> => {
    if (answering !== null) {
      return
    }
    setAnswering(item.key)
    setError(null)
    let code: StewardViewErrorCode | null = null
    try {
      const result = await window.api.steward.setDecisionHandled(
        item.source === 'run'
          ? { runId: item.run.id, handled }
          : { projectEventId: item.event.id, handled }
      )
      code = 'error' in result ? result.error.code : null
    } catch {
      // A rejected IPC call carries no code; the read-failed analogue is the honest generic.
      code = 'steward_read_failed'
    }
    setAnswering(null)
    if (code !== null) {
      setError(code)
      return
    }
    // Nothing is removed here: the decision leaves the list when the ledger says it has been
    // answered, so the pane can never disagree with what was actually recorded.
    onChanged()
  }

  /** M3's answer: every one of the seven actions reaches the router (R11-5). */
  const answerWithRouter = async (
    item: StewardDecisionItem,
    action: StewardCardAction
  ): Promise<void> => {
    if (answering !== null || item.source !== 'project-event' || action.action === 'mark-handled') {
      return
    }
    setAnswering(item.key)
    setError(null)
    const code = await humanActionOf(action, feedback[item.key])
    setAnswering(null)
    if (code !== null) {
      setError(code)
      return
    }
    onChanged()
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 px-6 py-4">
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {answerFailureMessage(error)}
        </p>
      )}
      {built.pending.length === 0 ? (
        <StewardDecisionsEmptyState />
      ) : (
        <ul
          role="list"
          aria-label={translate(
            'auto.components.steward.steward.decisions.pane.pendingLabel',
            'Waiting for you'
          )}
          className="space-y-2"
        >
          {built.pending.map((item) => (
            <li
              key={item.key}
              data-steward-decision-key={item.key}
              data-steward-focus={focusedKey === item.key ? 'true' : undefined}
              className={cn(
                'rounded-md border px-3 py-2',
                focusedKey === item.key
                  ? 'border-primary bg-primary/5 ring-1 ring-primary/40'
                  : 'border-border/60'
              )}
            >
              <button
                type="button"
                aria-expanded={expanded.has(item.key)}
                onClick={() => toggle(item.key)}
                // Why: a native button also clicks itself on Enter, which would toggle straight back.
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    toggle(item.key)
                  } else if (event.key === 'Escape' && expanded.has(item.key)) {
                    // Escape closes the evidence; reading is not answering, so nothing is written.
                    event.preventDefault()
                    toggle(item.key)
                  }
                }}
                className="flex w-full flex-col gap-0.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <span className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[11px] font-medium',
                      chipClass(item)
                    )}
                  >
                    {decisionTitle(item)}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">{item.projectName}</span>
                </span>
                <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                  {item.source === 'run' ? <span>{decisionRunAnchor(item.run)}</span> : null}
                  <span>
                    {translate(
                      'auto.components.steward.steward.decisions.pane.recordedAt',
                      'Recorded {{value0}}',
                      { value0: formatLedgerTime(decisionTime(item)) }
                    )}
                  </span>
                </span>
              </button>
              {expanded.has(item.key) ? (
                <DecisionEvidence
                  item={item}
                  events={item.source === 'run' ? sessionEvents.get(item.run.id) : undefined}
                  eventsFailed={item.source === 'run' && eventsMissing.has(item.run.id)}
                />
              ) : null}
              {item.source === 'project-event' ? (
                <div className="mt-2">
                  {cardSpecOf(item.event.kind)?.note === undefined ? null : (
                    <p className="text-xs text-muted-foreground">
                      {cardSpecOf(item.event.kind)?.note}
                    </p>
                  )}
                </div>
              ) : null}
              <DecisionActions
                item={item}
                feedback={feedback[item.key] ?? ''}
                answering={answering !== null}
                onFeedback={(value) =>
                  setFeedback((current) => ({ ...current, [item.key]: value }))
                }
                onMarker={() => void answer(item, true)}
                onRouterAnswer={(action) => void answerWithRouter(item, action)}
              />
            </li>
          ))}
        </ul>
      )}
      {built.handled.length === 0 ? null : (
        <section className="mt-auto space-y-2 border-t border-border pt-3">
          <button
            type="button"
            aria-expanded={showHandled}
            onClick={() => setShowHandled((current) => !current)}
            className="rounded-sm text-xs font-semibold uppercase tracking-wide text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            {translate(
              'auto.components.steward.steward.decisions.pane.handledHeading',
              'Recently handled'
            )}
          </button>
          {showHandled ? (
            <ul
              role="list"
              aria-label={translate(
                'auto.components.steward.steward.decisions.pane.handledLabel',
                'Recently handled'
              )}
              className="space-y-1.5"
            >
              {built.handled.map((item) => (
                <li
                  key={item.key}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-1.5"
                >
                  <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{decisionTitle(item)}</span>
                    <span>{item.projectName}</span>
                    <time dateTime={new Date(decisionTime(item)).toISOString()}>
                      {formatLedgerTime(decisionTime(item))}
                    </time>
                  </span>
                  {/* M3 answers are decisions of their own; taking one back is not a marker write. */}
                  {answersWithMarker(item) ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={answering !== null}
                      onClick={() => void answer(item, false)}
                    >
                      {translate('auto.components.steward.steward.decisions.pane.undo', 'Undo')}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      )}
    </div>
  )
}

/** One M3 answer: the action as the card lists it, plus the feedback only a redo reads. */
async function humanActionOf(
  action: StewardCardAction,
  feedback: string | undefined
): Promise<StewardViewErrorCode | null> {
  if (action.action === 'mark-handled') {
    return null
  }
  const args: StewardHumanActionArgs = {
    action: action.action,
    targetId: action.targetId,
    ...(action.decisionId === undefined ? {} : { decisionId: action.decisionId }),
    ...(action.takesFeedback === true && (feedback ?? '') !== '' ? { feedback } : {})
  }
  try {
    const result = await window.api.steward.humanAction(args)
    return 'error' in result ? result.error.code : null
  } catch {
    return 'steward_read_failed'
  }
}

/**
 * A card's answer row (§2.4): the feedback field a redo needs, then its buttons in the design's
 * order. An M2 run card gets the one marker button; a failed launch gets the same button through
 * its own `mark-handled` action, so its route stays `steward:setDecisionHandled`.
 */
function DecisionActions({
  item,
  feedback,
  answering,
  onFeedback,
  onMarker,
  onRouterAnswer
}: {
  item: StewardDecisionItem
  feedback: string
  answering: boolean
  onFeedback: (value: string) => void
  onMarker: () => void
  onRouterAnswer: (action: StewardCardAction) => void
}): React.JSX.Element | null {
  if (item.source !== 'project-event') {
    return (
      <div data-steward-card-actions="true" className="mt-2">
        <Button type="button" variant="outline" size="xs" disabled={answering} onClick={onMarker}>
          {translate(
            'auto.components.steward.steward.decisions.pane.markHandled',
            'Mark as handled'
          )}
        </Button>
      </div>
    )
  }
  if (cardSpecOf(item.event.kind) === null) {
    return null
  }
  return (
    <div data-steward-card-actions="true" className="mt-2 flex flex-wrap items-center gap-1.5">
      {item.actions.some((action) => action.takesFeedback === true) ? (
        <input
          type="text"
          value={feedback}
          placeholder={translate(
            'auto.components.steward.steward.decisions.pane.feedbackPlaceholder',
            'Feedback for the retry'
          )}
          onChange={(event) => onFeedback(event.target.value)}
          className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-transparent px-2 text-xs"
        />
      ) : null}
      {item.actions.map((action) => (
        <Button
          key={action.action}
          type="button"
          variant={action.action === 'reject-dispatch' ? 'outline' : 'secondary'}
          size="xs"
          disabled={answering}
          onClick={() => (action.action === 'mark-handled' ? onMarker() : onRouterAnswer(action))}
        >
          {action.label}
        </Button>
      ))}
    </div>
  )
}

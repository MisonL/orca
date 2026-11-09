import { useEffect, useMemo, useState } from 'react'
import type React from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type {
  StewardEventView,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import { DecisionEvidence } from './steward-decision-evidence'
import {
  buildDecisions,
  decisionRunAnchor,
  type StewardDecisionItem,
  type StewardRunDecision
} from './steward-decisions-model'
import { formatLedgerTime, runStateLabel } from './steward-ledger-model'
import { StewardDecisionsEmptyState } from './steward-states'
import type { StewardViewErrorCode } from './steward-view-types'

const NOTHING_EXPANDED: ReadonlySet<string> = new Set()
const NO_SESSION_EVENTS: ReadonlyMap<string, readonly StewardEventView[]> = new Map()

/** Per-code copy: "the ledger is closed" and "this decision is gone" need different next steps. */
function answerFailureMessage(code: StewardViewErrorCode): string {
  if (code === 'steward_ledger_unavailable') {
    return translate(
      'auto.components.steward.steward.decisions.pane.ledgerClosed',
      'The ledger is not open on this machine, so nothing was recorded.'
    )
  }
  if (code === 'steward_run_not_found' || code === 'steward_event_not_found') {
    return translate(
      'auto.components.steward.steward.decisions.pane.decisionGone',
      'The ledger no longer holds this decision, so nothing was recorded.'
    )
  }
  return translate(
    'auto.components.steward.steward.decisions.pane.answerFailed',
    'The answer could not be recorded.'
  )
}

function chipClass(item: StewardDecisionItem): string {
  if (item.source === 'project-event') {
    return 'bg-destructive/10 text-destructive'
  }
  return item.run.state === 'needs-human'
    ? 'bg-destructive/10 text-destructive'
    : 'bg-muted text-muted-foreground'
}

function decisionTitle(item: StewardDecisionItem): string {
  return item.source === 'run'
    ? runStateLabel(item.run.state)
    : translate('auto.components.steward.steward.decisions.pane.launchFailed', 'Launch failed')
}

function decisionTime(item: StewardDecisionItem): number {
  // R22: the card's own stamp, never `run.updatedAt` — that field moves when a person answers.
  return item.at
}

/**
 * 待你拍板 (§7.5): the runs the ledger stopped for a person and the launches that failed before they
 * became runs, newest first. Answering one records the marker and takes nothing else — `needs-human`
 * stays terminal, because "I have seen this" is not "run it again".
 *
 * The evidence behind a card is deliberately fetched on expand, and never with the payload opt-in:
 * a run's prompt is the sensitive part of its history, and this pane only needs what happened.
 */
export function StewardDecisionsPane({
  projects,
  runs,
  projectEvents,
  highlightFirst = false,
  onChanged
}: {
  projects: readonly StewardProjectView[]
  runs: readonly StewardRunView[]
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  /**
   * §6.5: a notification or badge click lands "on the top decision", which is a position on screen —
   * the first row, not a deep link (M2 has no stable route id yet).
   */
  highlightFirst?: boolean
  /** Re-read the ledger after a write. The main process pushes the same change for other windows. */
  onChanged: () => void
}): React.JSX.Element {
  const decisions = useMemo(
    () => buildDecisions(projects, runs, projectEvents),
    [projects, runs, projectEvents]
  )
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(NOTHING_EXPANDED)
  const [showHandled, setShowHandled] = useState(false)
  const [answering, setAnswering] = useState<string | null>(null)
  const [error, setError] = useState<StewardViewErrorCode | null>(null)
  const [sessionEvents, setSessionEvents] =
    useState<ReadonlyMap<string, readonly StewardEventView[]>>(NO_SESSION_EVENTS)
  const [eventsMissing, setEventsMissing] = useState<ReadonlySet<string>>(NOTHING_EXPANDED)
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const newestPendingKey = decisions.pending[0]?.key ?? null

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
  const expandedRunIds = [...decisions.pending, ...decisions.handled]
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

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 px-6 py-4">
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {answerFailureMessage(error)}
        </p>
      )}
      {decisions.pending.length === 0 ? (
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
          {decisions.pending.map((item) => (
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
                  }
                }}
                className="flex w-full flex-col gap-0.5 rounded-sm text-left"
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
              <div className="mt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={answering !== null}
                  onClick={() => void answer(item, true)}
                >
                  {translate(
                    'auto.components.steward.steward.decisions.pane.markHandled',
                    'Mark as handled'
                  )}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {decisions.handled.length === 0 ? null : (
        <section className="mt-auto space-y-2 border-t border-border pt-3">
          <button
            type="button"
            aria-expanded={showHandled}
            onClick={() => setShowHandled((current) => !current)}
            className="text-xs font-semibold uppercase tracking-wide text-muted-foreground hover:text-foreground"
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
              {decisions.handled.map((item) => (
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
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={answering !== null}
                    onClick={() => void answer(item, false)}
                  >
                    {translate('auto.components.steward.steward.decisions.pane.undo', 'Undo')}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      )}
    </div>
  )
}

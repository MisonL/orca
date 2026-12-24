import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { useEffect, useRef, useState } from 'react'
import type React from 'react'
import { SUGGESTION_NOTE_MAX } from '../../../../shared/steward-look-view-types'
import type { StewardSuggestionView } from '../../../../shared/steward-look-view-types'
import { formatLedgerTime } from './steward-ledger-model'

/**
 * The suggestions a look left behind (M5 §4.7): the one visible output of 四处看看. Self-contained
 * like the outcomes pane — it reads once per `refreshKey`, keeps its own list, and re-reads after
 * either lifecycle write. 开始 hands the store's `ask` to the page, which pre-fills the compose: the
 * suggestion becomes work only when a person sends it (they may edit the words first).
 *
 * §4.10 (D-M5-11) shapes the two ends of a dismissal. 关闭 no longer writes on the first click: it
 * expands into an optional note with 仍要关闭 / 取消, because a dismissal is silent and unrepeatable —
 * the step is the confirmation, and the reason the ledger could never keep now has a place. The cost
 * is one extra click, paid on purpose. The group 已关闭 reads back the recent dismissals with their
 * notes, collapsed by default.
 *
 * Unread is measured against `stewardSuggestionsSeenAt`, the stored anchor this pane advances once
 * the list is on screen. The anchor is best-effort (a failed write only costs a repeated count).
 */
export type StewardSuggestionsPaneProps = {
  /** Changes whenever the ledger did; the pane re-reads on each new value. */
  refreshKey: unknown
  projectName: (projectId: string) => string
  /** 开始: the `ask` the store answered, for the page's compose to pre-fill. */
  onStart: (goal: string) => void
  /** Called when the read failed, so the page can name it beside its other read failures. */
  onReadFailed?: () => void
}

export function StewardSuggestionsPane({
  refreshKey,
  projectName,
  onStart,
  onReadFailed
}: StewardSuggestionsPaneProps): React.JSX.Element | null {
  const [rows, setRows] = useState<StewardSuggestionView[] | null>(null)
  const [dismissedRows, setDismissedRows] = useState<StewardSuggestionView[]>([])
  const [showDismissed, setShowDismissed] = useState(false)
  const [dismissTarget, setDismissTarget] = useState<number | null>(null)
  const [noteText, setNoteText] = useState('')
  const [dismissRefused, setDismissRefused] = useState(false)
  const [epoch, setEpoch] = useState(0)
  // The anchor as it stood when this pane opened: unread is measured against it, and the pane then
  // advances it, so reopening shows a zero count for what was just seen.
  const [seenAt, setSeenAt] = useState<number | null>(null)
  const anchorRead = useRef(false)

  useEffect(() => {
    if (anchorRead.current) {
      return
    }
    anchorRead.current = true
    let cancelled = false
    window.api.ui
      .get()
      .then((ui) => {
        if (!cancelled) {
          setSeenAt(ui?.stewardSuggestionsSeenAt ?? 0)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSeenAt(0)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    // The two reads are deliberately independent (review R2-P2): the open list is the pane's spine,
    // the dismissed read-back only feeds its group. A rejected or throwing second read must never
    // blank a list that arrived fine — and a pane that unmounts before either lands must not advance
    // the seen anchor for rows the person never saw (review R2-P1: `cancelled` is that guard; the
    // cleanup below is what makes it one).
    let cancelled = false
    void Promise.resolve()
      .then(() => window.api.steward.listDismissedSuggestions())
      .then(
        (result) => {
          if (cancelled) {
            return
          }
          setDismissedRows('error' in result ? [] : result.suggestions)
        },
        () => {
          if (!cancelled) {
            setDismissedRows([])
          }
        }
      )
    void Promise.resolve()
      .then(() => window.api.steward.listSuggestions())
      .then(
        (result) => {
          if (cancelled) {
            return
          }
          if ('error' in result) {
            onReadFailed?.()
            setRows(null)
            return
          }
          setRows(result.suggestions)
          // The list is in front of the person now; the next visit starts from this moment.
          window.api.ui.set({ stewardSuggestionsSeenAt: Date.now() }).catch(() => undefined)
        },
        () => {
          if (!cancelled) {
            onReadFailed?.()
            setRows(null)
          }
        }
      )
    return () => {
      cancelled = true
    }
    // `refreshKey` is the ledger's change signal; `epoch` re-reads after this pane's own writes.
  }, [refreshKey, epoch, onReadFailed])

  if (rows === null) {
    return null
  }

  const openDismiss = (row: StewardSuggestionView): void => {
    setDismissTarget(row.id)
    setNoteText('')
    setDismissRefused(false)
  }

  const cancelDismiss = (): void => {
    setDismissTarget(null)
    setNoteText('')
    setDismissRefused(false)
  }

  const confirmDismiss = (row: StewardSuggestionView): void => {
    void window.api.steward
      .dismissSuggestion({ projectId: row.projectId, id: row.id, note: noteText })
      .then(
        (result) => {
          if ('error' in result) {
            // The row is kept expanded with the reason visible: a refused dismissal must not look
            // like a dismissed one (§4.10; the stale-card case is exactly why the note is separate).
            setDismissRefused(true)
            return
          }
          setDismissTarget(null)
          setNoteText('')
          setEpoch((value) => value + 1)
        },
        () => setDismissRefused(true)
      )
  }

  const start = (row: StewardSuggestionView): void => {
    void window.api.steward.startSuggestion({ projectId: row.projectId, id: row.id }).then(
      (result) => {
        if ('error' in result) {
          return
        }
        setEpoch((value) => value + 1)
        onStart(result.goal)
      },
      () => undefined
    )
  }

  const unread = seenAt === null ? 0 : rows.filter((row) => row.createdAt > seenAt).length
  return (
    <section className="space-y-2 px-6 pt-4">
      <div className="flex items-center gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide">
          {translate('auto.components.steward.steward.suggestions.title', 'Suggestions')}
        </h2>
        {unread > 0 ? (
          <span className="rounded-full bg-accent px-2 py-0.5 text-[10px] font-medium text-accent-foreground">
            {translate('auto.components.steward.steward.suggestions.unread', '{{count}} new', {
              count: unread
            })}
          </span>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">
          {translate(
            'auto.components.steward.steward.suggestions.empty',
            'No suggestions right now.'
          )}
        </p>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li
              key={`${row.projectId}:${String(row.id)}`}
              className="flex items-start justify-between gap-3 rounded-md border border-border/60 px-3 py-2"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="text-xs font-medium text-foreground">{row.title}</p>
                <p className="text-[11px] text-muted-foreground">{row.why}</p>
                <p className="truncate text-[10px] text-muted-foreground">
                  {projectName(row.projectId)}
                  {row.link === null ? '' : ` · ${row.link}`}
                </p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1.5">
                {dismissTarget === row.id ? (
                  <>
                    <textarea
                      rows={2}
                      className="w-52 rounded-md border border-border/60 bg-transparent px-2 py-1 text-[11px] text-foreground"
                      maxLength={SUGGESTION_NOTE_MAX}
                      placeholder={translate(
                        'auto.components.steward.steward.suggestions.dismissNotePlaceholder',
                        'Why are you skipping this? (optional)'
                      )}
                      value={noteText}
                      onChange={(event) => setNoteText(event.target.value)}
                    />
                    <div className="flex items-center gap-2">
                      <Button size="sm" onClick={() => confirmDismiss(row)}>
                        {translate(
                          'auto.components.steward.steward.suggestions.dismissConfirm',
                          'Dismiss anyway'
                        )}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={cancelDismiss}>
                        {translate(
                          'auto.components.steward.steward.suggestions.dismissCancel',
                          'Cancel'
                        )}
                      </Button>
                    </div>
                    {dismissRefused ? (
                      <p className="text-[10px] text-destructive">
                        {translate(
                          'auto.components.steward.steward.suggestions.dismissFailed',
                          'The suggestion could not be dismissed; it may already have been handled.'
                        )}
                      </p>
                    ) : null}
                  </>
                ) : (
                  <div className="flex items-center gap-2">
                    <Button size="sm" onClick={() => start(row)}>
                      {translate('auto.components.steward.steward.suggestions.start', 'Start')}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => openDismiss(row)}>
                      {translate('auto.components.steward.steward.suggestions.dismiss', 'Dismiss')}
                    </Button>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {dismissedRows.length === 0 ? null : (
        <div className="space-y-1 pb-4">
          <button
            type="button"
            className="text-[11px] font-medium text-muted-foreground"
            onClick={() => setShowDismissed((value) => !value)}
          >
            {translate(
              'auto.components.steward.steward.suggestions.dismissedTitle',
              'Dismissed ({{count}})',
              { count: dismissedRows.length }
            )}
          </button>
          {showDismissed ? (
            <ul className="space-y-1.5">
              {dismissedRows.map((row) => (
                <li key={`${row.projectId}:${String(row.id)}`} className="space-y-0.5">
                  <p className="text-[11px] text-foreground">{row.title}</p>
                  {row.resolutionNote === '' ? null : (
                    <p className="text-[11px] text-muted-foreground">{row.resolutionNote}</p>
                  )}
                  <p className="text-[10px] text-muted-foreground">
                    {formatLedgerTime(row.resolvedAt ?? row.createdAt)}
                  </p>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </section>
  )
}

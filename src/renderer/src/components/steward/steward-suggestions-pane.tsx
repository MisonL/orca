import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { useEffect, useRef, useState } from 'react'
import type React from 'react'
import type { StewardSuggestionView } from '../../../../shared/steward-look-view-types'

/**
 * The suggestions a look left behind (M5 §4.7): the one visible output of 四处看看. Self-contained
 * like the outcomes pane — it reads once per `refreshKey`, keeps its own list, and re-reads after
 * either lifecycle write. 开始 hands the store's `ask` to the page, which pre-fills the compose: the
 * suggestion becomes work only when a person sends it (they may edit the words first).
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
    let cancelled = false
    window.api.steward
      .listSuggestions()
      .then((result) => {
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
      })
      .catch(() => {
        if (!cancelled) {
          onReadFailed?.()
          setRows(null)
        }
      })
    return () => {
      cancelled = true
    }
    // `refreshKey` is the ledger's change signal; `epoch` re-reads after this pane's own writes.
  }, [refreshKey, epoch, onReadFailed])

  if (rows === null) {
    return null
  }

  const dismiss = (row: StewardSuggestionView): void => {
    void window.api.steward.dismissSuggestion({ projectId: row.projectId, id: row.id }).then(
      () => setEpoch((value) => value + 1),
      () => undefined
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
              <div className="flex shrink-0 items-center gap-2">
                <Button size="sm" onClick={() => start(row)}>
                  {translate('auto.components.steward.steward.suggestions.start', 'Start')}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => dismiss(row)}>
                  {translate('auto.components.steward.steward.suggestions.dismiss', 'Dismiss')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

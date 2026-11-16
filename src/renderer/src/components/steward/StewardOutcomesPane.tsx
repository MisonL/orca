/**
 * 成果段's pane (design §10, M4 Task 1): the fetch plus the empty case, above the briefing.
 *
 * Self-contained on purpose — the page already carries six reads, and a seventh `useState` pair
 * there would make the entry rule harder to follow. The pane reads once per `refreshKey` and renders
 * nothing when the ledger holds no produced work: the section must not become a second empty state
 * competing with the briefing's silence rule (§7.4).
 *
 * A failed read renders nothing either, and says so through the same banner channel as the ledger's
 * other reads — a projection the steward could not compute must not look like "the steward produced
 * nothing".
 */
import { useEffect, useState } from 'react'
import type React from 'react'
import type { StewardOutcomeRow } from '../../../../shared/steward-view-types'
import { StewardOutcomes } from './StewardOutcomes'

export type StewardOutcomesPaneProps = {
  /** Changes whenever the ledger did; the pane re-reads on each new value. */
  refreshKey: unknown
  projectName: (projectId: string) => string
  /** Called when the read failed, so the page can show one banner rather than a silent gap. */
  onReadFailed?: () => void
}

export function StewardOutcomesPane({
  refreshKey,
  projectName,
  onReadFailed
}: StewardOutcomesPaneProps): React.JSX.Element | null {
  const [rows, setRows] = useState<StewardOutcomeRow[]>([])

  useEffect(() => {
    let cancelled = false
    window.api.steward
      .listOutcomeRows()
      .then((result) => {
        if (cancelled) {
          return
        }
        if ('error' in result) {
          onReadFailed?.()
          setRows([])
          return
        }
        setRows(result.rows)
      })
      .catch(() => {
        if (!cancelled) {
          onReadFailed?.()
          setRows([])
        }
      })
    return () => {
      cancelled = true
    }
    // `refreshKey` is the ledger's change signal; `onReadFailed` is a stable callback from the page.
  }, [refreshKey, onReadFailed])

  return <StewardOutcomes rows={rows} projectName={projectName} />
}

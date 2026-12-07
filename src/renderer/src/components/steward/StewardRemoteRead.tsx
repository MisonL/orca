/**
 * The desktop's steward view when orcad owns the ledger (M4 §6.2/§6.4, C-M4-18): a thin read over the
 * paired connection, rendered in the same shape the local pane shows.
 *
 * It is deliberately separate from `StewardOutcomesPane`: that pane reads this process's ledger, and a
 * viewer process has none. This one asks orcad for `steward.read.outcomes` and renders only what the
 * remote DTO carries — the card handle (`targetId`) and the state, worded in this window's language
 * (`remoteOutcomeLabel`), never the host's own label copy. When the call cannot be made, it says so
 * in the banner's channel instead of rendering an empty section, because "unreachable" and "nothing
 * was produced" must never look alike.
 */
import { useEffect, useMemo, useState } from 'react'
import type React from 'react'
import { translate } from '@/i18n/i18n'
import type { StewardRemoteOutcome } from '../../../../shared/steward-remote-types'
import { remoteOutcomeLabel } from './steward-outcome-labels'

export type StewardRemoteOutcomesList = {
  reachable: boolean
  rows: StewardRemoteOutcome[]
}

export type StewardRemoteReadProps = {
  /** Which paired environment's steward to read; the desktop always runs its own, so it is named. */
  environmentId: string
  /** Changes whenever something asks for a refresh; the component re-reads on each new value. */
  refreshKey: unknown
  /** Called when orcad could not be reached, so the page can show its banner once. */
  onUnreachable?: () => void
  /** Test seam: the read itself. Defaults to the preload's `remoteRead`. */
  read?: () => Promise<StewardRemoteOutcomesList>
}

export function defaultRemoteOutcomesRead(
  environmentId: string
): Promise<StewardRemoteOutcomesList> {
  return window.api.steward
    .remoteRead({ environmentId, method: 'steward.read.outcomes' })
    .then((answer) =>
      answer.reachable
        ? {
            reachable: true,
            rows: ((answer.result.rows ?? []) as StewardRemoteOutcome[]).filter(
              (row) => row.kind === 'task' || row.kind === 'card'
            )
          }
        : { reachable: false, rows: [] }
    )
    .catch(() => ({ reachable: false, rows: [] }))
}

export function StewardRemoteRead({
  environmentId,
  refreshKey,
  onUnreachable,
  read
}: StewardRemoteReadProps): React.JSX.Element | null {
  const [list, setList] = useState<StewardRemoteOutcomesList | null>(null)
  const defaultRead = useMemo(() => () => defaultRemoteOutcomesRead(environmentId), [environmentId])
  const readNow = read ?? defaultRead

  useEffect(() => {
    let cancelled = false
    void readNow().then((answer) => {
      if (cancelled) {
        return
      }
      if (!answer.reachable) {
        onUnreachable?.()
      }
      setList(answer)
    })
    return () => {
      cancelled = true
    }
  }, [refreshKey, onUnreachable, readNow])

  if (list === null || !list.reachable) {
    // Nothing, or the banner from the page: either way no empty-state masquerade.
    return null
  }
  if (list.rows.length === 0) {
    return null
  }
  return (
    <section data-steward-remote-outcomes="">
      <h2 className="text-sm font-medium">
        {translate('auto.components.steward.StewardRemoteRead.title', 'Stable history')}
      </h2>
      <ul className="mt-2 space-y-1">
        {list.rows.map((row) => (
          <li key={row.ref} className="text-sm" data-state={row.state}>
            <span>{remoteOutcomeLabel(row)}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

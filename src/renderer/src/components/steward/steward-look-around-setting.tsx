import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { translate } from '@/i18n/i18n'
import { useEffect, useId, useRef, useState } from 'react'
import type React from 'react'
import type { StewardLookAroundSettings } from '../../../../shared/steward-settings-types'
import type { StewardLookStatusView } from '../../../../shared/steward-look-view-types'

/**
 * 四处看看 (M5 §4.4/§4.6), as a person configures it. Pure props for the switch, like the budget and
 * GitHub blocks — the page owns the settings store. The ledger half (which project is paused, and
 * for how long it has been failing) is self-read on every `refreshKey`, the same shape the outcomes
 * pane uses: a pause is a ledger fact, and the switch alone would hide it.
 *
 * The switch writes only `enabled`: absence means the feature never runs, and a block that does not
 * enable itself is how this block says "off".
 */
export function StewardLookAroundSetting({
  lookAround,
  onChange,
  refreshKey,
  projectName
}: {
  /** The profile's block, or `undefined` when nobody ever configured one (looks never run). */
  lookAround: StewardLookAroundSettings | undefined
  /** The page's write. A promise lets this block keep unsent edits across an in-flight write. */
  onChange: (next: StewardLookAroundSettings) => Promise<void> | void
  /** Wakes the status read when the ledger changed. */
  refreshKey: unknown
  /** The project a status row belongs to, as the person knows it. */
  projectName: (projectId: string) => string
}): React.JSX.Element {
  const enabledId = useId()
  // What this block has written but the props have not echoed yet: a second click inside that window
  // must build on this value, not on the stale prop (the same rule the budget block follows).
  const [pending, setPending] = useState<StewardLookAroundSettings | undefined>(undefined)
  const writeSeq = useRef(0)
  const current = pending ?? lookAround ?? {}
  const enabled = current.enabled === true
  const [statuses, setStatuses] = useState<StewardLookStatusView[]>([])
  const [statusEpoch, setStatusEpoch] = useState(0)

  useEffect(() => {
    let cancelled = false
    window.api.steward
      .lookStatus()
      .then((result) => {
        if (!cancelled) {
          // A failed read shows no pause rows rather than an invented one; the switch still works.
          setStatuses('error' in result ? [] : result.statuses)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatuses([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey, statusEpoch])

  const write = (next: StewardLookAroundSettings): void => {
    if (JSON.stringify(next) === JSON.stringify(current)) {
      return
    }
    const seq = writeSeq.current + 1
    writeSeq.current = seq
    setPending(next)
    const settle = (): void => {
      if (seq === writeSeq.current) {
        setPending(undefined)
      }
    }
    try {
      const inFlight = onChange(next)
      if (inFlight !== undefined && typeof inFlight.then === 'function') {
        void inFlight.then(settle, settle)
        return
      }
    } catch {
      // A synchronous failure leaves the props as the truth; settle below restores them.
    }
    settle()
  }

  const reopen = (projectId: string): void => {
    void window.api.steward.clearLookAroundPause({ projectId }).then(
      () => setStatusEpoch((epoch) => epoch + 1),
      () => undefined
    )
  }

  const paused = statuses.filter((row) => row.pausedAt !== null)
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2">
        <Checkbox
          id={enabledId}
          checked={enabled}
          onCheckedChange={(value) => write({ ...current, enabled: value === true })}
        />
        <div className="space-y-0.5">
          <label htmlFor={enabledId} className="text-xs font-medium text-foreground">
            {translate(
              'auto.components.steward.steward.settings.look.enabled',
              'Look around once a day, read-only'
            )}
          </label>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.steward.steward.settings.look.enabledHint',
              'Each project gets one look a day: the run reads the checkout, writes no file and leaves at most three suggestions.'
            )}
          </p>
        </div>
      </div>

      {paused.length > 0 ? (
        <div className="space-y-2 pl-6">
          {paused.map((row) => (
            <div key={row.projectId} className="flex items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-xs font-medium text-foreground">{projectName(row.projectId)}</p>
                <p className="text-[11px] text-muted-foreground">
                  {translate(
                    'auto.components.steward.steward.settings.look.paused',
                    'Paused after 10 consecutive failed looks'
                  )}
                </p>
              </div>
              <Button variant="outline" size="sm" onClick={() => reopen(row.projectId)}>
                {translate('auto.components.steward.steward.settings.look.resume', 'Reopen')}
              </Button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

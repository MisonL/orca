import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { translate } from '@/i18n/i18n'
import { useEffect, useId, useRef, useState } from 'react'
import type React from 'react'
import type { StewardLookAroundSettings } from '../../../../shared/steward-settings-types'
import type { StewardLookStatusView } from '../../../../shared/steward-look-view-types'

/** The caps worth one click; a profile may still hold any value in 5–60 and is shown as it stands. */
const AWAKE_CAP_CHOICES: readonly number[] = [10, 15, 30, 45, 60]
const AWAKE_CAP_DEFAULT_MINUTES = 10
const AWAKE_CAP_MIN_MINUTES = 5
const AWAKE_CAP_MAX_MINUTES = 60

/** Mirrors `lookAwakeCapMinutesOf` in the main process, so the pane shows what that reader would use. */
function clampAwakeCap(asked: number | undefined): number {
  if (typeof asked !== 'number' || !Number.isFinite(asked)) {
    return AWAKE_CAP_DEFAULT_MINUTES
  }
  return Math.min(Math.max(Math.round(asked), AWAKE_CAP_MIN_MINUTES), AWAKE_CAP_MAX_MINUTES)
}

/**
 * 四处看看 (M5 §4.4/§4.6), as a person configures it. Pure props for the switch, like the budget and
 * GitHub blocks — the page owns the settings store. The ledger half (which project is paused, and
 * for how long it has been failing) is self-read on every `refreshKey`, the same shape the outcomes
 * pane uses: a pause is a ledger fact, and the switch alone would hide it.
 *
 * The switch writes `enabled`, the schedule writes `cadence`, and the cap writes `awakeCapMinutes`;
 * absence of `enabled` means the feature never runs, and a block that does not enable itself is how
 * this block says "off".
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
  const cadenceId = useId()
  const capId = useId()
  // What this block has written but the props have not echoed yet: a second click inside that window
  // must build on this value, not on the stale prop (the same rule the budget block follows).
  const [pending, setPending] = useState<StewardLookAroundSettings | undefined>(undefined)
  const writeSeq = useRef(0)
  const current = pending ?? lookAround ?? {}
  const enabled = current.enabled === true
  // One look a day unless the profile asks for six-hour slots; anything else reads as the default.
  const cadence = current.cadence === 'hourly6' ? 'hourly6' : 'daily'
  // The awake cap the main process would apply (5–60, default 10); shown here without importing it.
  const awakeCap = clampAwakeCap(current.awakeCapMinutes)
  const capChoices = AWAKE_CAP_CHOICES.includes(awakeCap)
    ? AWAKE_CAP_CHOICES
    : [...AWAKE_CAP_CHOICES, awakeCap].sort((a, b) => a - b)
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
              'Look around, read-only'
            )}
          </label>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.steward.steward.settings.look.enabledHint',
              'Each project gets a look in every slot: the run reads the checkout, writes no file and leaves at most three suggestions.'
            )}
          </p>
        </div>
      </div>

      {enabled ? (
        <div className="space-y-1 pl-6">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={cadenceId} className="text-xs font-medium text-foreground">
              {translate('auto.components.steward.steward.settings.look.cadence', 'Look schedule')}
            </label>
            <select
              id={cadenceId}
              value={cadence}
              onChange={(event) => {
                const next = event.currentTarget.value
                write({ ...current, cadence: next === 'hourly6' ? 'hourly6' : 'daily' })
              }}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
            >
              <option value="daily">
                {translate(
                  'auto.components.steward.steward.settings.look.cadenceDaily',
                  'Once a day'
                )}
              </option>
              <option value="hourly6">
                {translate(
                  'auto.components.steward.steward.settings.look.cadenceHourly6',
                  'Every 6 hours'
                )}
              </option>
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={capId} className="text-xs font-medium text-foreground">
              {translate(
                'auto.components.steward.steward.settings.look.awakeCap',
                'Stop a look after'
              )}
            </label>
            <select
              id={capId}
              value={String(awakeCap)}
              onChange={(event) =>
                write({ ...current, awakeCapMinutes: Number(event.currentTarget.value) })
              }
              className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
            >
              {capChoices.map((minutes) => (
                <option key={minutes} value={String(minutes)}>
                  {translate(
                    'auto.components.steward.steward.settings.look.awakeCapMinutes',
                    '{{minutes}} minutes',
                    { minutes }
                  )}
                </option>
              ))}
            </select>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.steward.steward.settings.look.awakeCapHint',
              'A host whose model answers slowly — through a relay, or with a long system prompt — needs a longer leash. The look is stopped once it has been awake this long.'
            )}
          </p>
        </div>
      ) : null}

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

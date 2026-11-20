import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { translate } from '@/i18n/i18n'
import { useId, useState } from 'react'
import type React from 'react'
import type { StewardScheduleView } from '../../../../shared/steward-view-types'
import { formatLedgerTime } from './steward-ledger-model'
import type { StewardViewErrorCode } from './steward-view-types'

/** Per-code copy for the create refusal: each one names a different fix for the person. */
function createFailureMessage(code: StewardViewErrorCode): string {
  if (code === 'steward_schedule_unreadable') {
    return translate(
      'auto.components.steward.steward.schedules.unreadable',
      'This timer text cannot be read by this build. An RRULE may only use FREQ, BYHOUR, BYMINUTE and BYDAY — COUNT, INTERVAL and UNTIL are refused rather than silently ignored.'
    )
  }
  if (code === 'steward_schedule_no_acceptance') {
    return translate(
      'auto.components.steward.steward.schedules.noAcceptance',
      'A timer needs both what it produces and how “done” will be checked.'
    )
  }
  if (code === 'steward_project_not_found') {
    return translate(
      'auto.components.steward.steward.schedules.projectMissing',
      'The ledger no longer knows this project, so the timer was not created.'
    )
  }
  if (code === 'steward_ledger_unavailable') {
    return translate(
      'auto.components.steward.steward.schedules.unavailable',
      'The ledger is not open on this machine, so the timer was not created.'
    )
  }
  return translate(
    'auto.components.steward.steward.schedules.failed',
    'The timer could not be created.'
  )
}

/**
 * 定时任务 (§5.4): the project's timers, and the one form that creates one.
 *
 * This is a **desktop-local** write (design §6.2 fixes the remote write surface at two methods), so
 * the form talks to `steward:createSchedule`, never to a forwarded channel. `acceptance` is sent
 * although the row does not keep it: C-M4-3 refuses a timer whose task or stated bar cannot be
 * written down, and that refusal is the whole point of asking.
 */
export function StewardSchedules({
  projectId,
  schedules,
  failed,
  onChanged
}: {
  projectId: string
  /** This project's timers, as the page's one ledger read returned them. */
  schedules: readonly StewardScheduleView[]
  /** The schedule read failed; the section says so instead of posing as “no timers”. */
  failed: boolean
  /** Re-read the ledger after a successful create. */
  onChanged: () => void
}): React.JSX.Element {
  const headingId = useId()
  const rruleId = useId()
  const textId = useId()
  const acceptanceId = useId()
  const [rrule, setRrule] = useState('')
  const [text, setText] = useState('')
  const [acceptance, setAcceptance] = useState('')
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<StewardViewErrorCode | null>(null)
  const canSend =
    rrule.trim().length > 0 && text.trim().length > 0 && acceptance.trim().length > 0 && !sending

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    // Emptiness is refused here as well as in main: a round trip cannot teach the person anything
    // the disabled button has not already said.
    if (!canSend) {
      return
    }
    setSending(true)
    setFailure(null)
    let code: StewardViewErrorCode | null = null
    try {
      const result = await window.api.steward.createSchedule({
        projectId,
        rrule,
        text,
        acceptance
      })
      code = 'error' in result ? result.error.code : null
    } catch {
      code = 'steward_read_failed'
    }
    setSending(false)
    if (code !== null) {
      // The words stay in the fields: retyping a timer to learn it was refused is worse.
      setFailure(code)
      return
    }
    setRrule('')
    setText('')
    setAcceptance('')
    onChanged()
  }

  return (
    <section aria-labelledby={headingId} className="space-y-2">
      <h3 id={headingId} className="text-xs font-semibold uppercase tracking-wide">
        {translate('auto.components.steward.steward.schedules.title', 'Timers')}
      </h3>
      {failed ? (
        <p className="text-xs text-destructive">
          {translate(
            'auto.components.steward.steward.schedules.readFailed',
            'The timers could not be read.'
          )}
        </p>
      ) : schedules.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {translate(
            'auto.components.steward.steward.schedules.empty',
            'No timers for this project yet.'
          )}
        </p>
      ) : (
        <ul role="list" className="space-y-1.5">
          {schedules.map((schedule) => (
            <li key={schedule.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                {schedule.rrule}
              </code>
              <span className="min-w-0 break-words">{schedule.text}</span>
              <span className="text-muted-foreground">
                {schedule.nextAt === null
                  ? translate(
                      'auto.components.steward.steward.schedules.noFuture',
                      'no upcoming instant'
                    )
                  : translate(
                      'auto.components.steward.steward.schedules.nextAt',
                      'next {{value0}}',
                      { value0: formatLedgerTime(schedule.nextAt) }
                    )}
              </span>
              {schedule.semanticsPinned === null ? null : (
                <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                  {schedule.semanticsPinned === 'pinned'
                    ? translate(
                        'auto.components.steward.steward.schedules.pinned',
                        'keeps its original times'
                      )
                    : translate(
                        'auto.components.steward.steward.schedules.current',
                        'uses the current reading'
                      )}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      <form className="space-y-1.5" onSubmit={(event) => void submit(event)}>
        <div className="space-y-1">
          <label htmlFor={rruleId} className="text-xs font-medium text-muted-foreground">
            {translate('auto.components.steward.steward.schedules.rruleLabel', 'When')}
          </label>
          <Input
            id={rruleId}
            type="text"
            value={rrule}
            density="compact"
            disabled={sending}
            placeholder={translate(
              'auto.components.steward.steward.schedules.rrulePlaceholder',
              'FREQ=DAILY;BYHOUR=9 or 0 9 * * *'
            )}
            onChange={(event) => setRrule(event.target.value)}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={textId} className="text-xs font-medium text-muted-foreground">
            {translate('auto.components.steward.steward.schedules.textLabel', 'What it produces')}
          </label>
          <Input
            id={textId}
            type="text"
            value={text}
            density="compact"
            disabled={sending}
            placeholder={translate(
              'auto.components.steward.steward.schedules.textPlaceholder',
              'One sentence the steward can turn into a task'
            )}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={acceptanceId} className="text-xs font-medium text-muted-foreground">
            {translate(
              'auto.components.steward.steward.schedules.acceptanceLabel',
              'How to check it'
            )}
          </label>
          <Input
            id={acceptanceId}
            type="text"
            value={acceptance}
            density="compact"
            disabled={sending}
            placeholder={translate(
              'auto.components.steward.steward.schedules.acceptancePlaceholder',
              'What result means this run is done'
            )}
            onChange={(event) => setAcceptance(event.target.value)}
          />
        </div>
        <Button type="submit" variant="outline" size="xs" disabled={!canSend}>
          {translate('auto.components.steward.steward.schedules.create', 'Create timer')}
        </Button>
        {failure === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            {createFailureMessage(failure)}
          </p>
        )}
      </form>
    </section>
  )
}

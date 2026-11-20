import { Checkbox } from '@/components/ui/checkbox'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { useEffect, useId, useMemo, useState } from 'react'
import type React from 'react'
import type {
  StewardDecisionView,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunOutcomeView,
  StewardRunView,
  StewardScheduleView,
  StewardTaskView
} from '../../../../shared/steward-view-types'
import { timelineEntryDetail, timelineEntryLabel } from './steward-history-copy'
import { buildProjectTimeline, formatLedgerTime } from './steward-ledger-model'
import { StewardPermissionSelect } from './steward-permission-select'
import { StewardProjectNote } from './steward-project-note'
import { StewardSchedules } from './steward-schedules'
import { StewardTaskSessions } from './steward-task-sessions'

const EMPTY_SENSITIVE_RUNS: ReadonlyMap<string, StewardRunView> = new Map()

/**
 * One project (§6.3): its own level and note, its sessions by task, and its history.
 *
 * R11B-9: `tasks` and `outcomes` arrive through props from the one ledger read the page performs —
 * this component never reads the ledger for them itself, so a refresh renders every section from one
 * snapshot. The only read it starts is the explicit sensitive opt-in (D-M2-4).
 */
export function StewardProjectDetail({
  project,
  displayName,
  runs,
  events,
  tasks,
  outcomes,
  decisions,
  schedules,
  schedulesFailed,
  tasksFailed,
  outcomesFailed,
  onChanged
}: {
  project: StewardProjectView
  displayName: string
  runs: readonly StewardRunView[]
  events: readonly StewardProjectEventView[]
  /** R11B-1: every task of this project, as the page's read returned them. */
  tasks: readonly StewardTaskView[]
  /** R11B-2: the conclusions of `runs`, by run id. */
  outcomes: ReadonlyMap<string, StewardRunOutcomeView>
  /** R11B-5: the recent judgements, the only source of a run's real permission. */
  decisions: readonly StewardDecisionView[]
  /** M4 §5.4: this project's timers, from the page's one read. */
  schedules: readonly StewardScheduleView[]
  schedulesFailed: boolean
  /** The task read failed; the sessions are still listed. */
  tasksFailed: boolean
  /** The outcome read failed; no run is called done from an unreadable conclusion. */
  outcomesFailed: boolean
  /** Re-read the ledger after a write so the pane shows what was recorded. */
  onChanged: () => void
}): React.JSX.Element {
  const sessionsLabelId = useId()
  const historyLabelId = useId()
  const sensitiveLabelId = useId()
  const sensitiveWarningId = useId()
  const [showSensitive, setShowSensitive] = useState(false)
  const sensitiveRuns = useStewardSensitiveRuns(project.id, runs, showSensitive)
  const timeline = useMemo(() => buildProjectTimeline(runs, events), [runs, events])

  return (
    <article className="flex min-w-0 flex-1 flex-col gap-4">
      <header className="space-y-1">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold">{displayName}</h2>
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
            {project.kind === 'git'
              ? translate('auto.components.steward.steward.project.detail.kindGit', 'Git worktree')
              : translate('auto.components.steward.steward.project.detail.kindFolder', 'Folder')}
          </span>
        </div>
        <p className="break-all font-mono text-[11px] text-muted-foreground">
          {project.worktreeId}
        </p>
      </header>

      <StewardPermissionSelect
        projectId={project.id}
        level={project.permissionLevel}
        onChanged={onChanged}
      />

      {/* §7.5: the note is a project-level action, so it sits with the project, not with a card. */}
      <StewardProjectNote projectId={project.id} onChanged={onChanged} />

      {/* §5.4: a timer belongs to the project it was created in, created from the same pane. */}
      <StewardSchedules
        projectId={project.id}
        schedules={schedules}
        failed={schedulesFailed}
        onChanged={onChanged}
      />

      <section aria-labelledby={sessionsLabelId} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={sessionsLabelId} className="text-xs font-semibold uppercase tracking-wide">
            {translate('auto.components.steward.steward.project.detail.sessions', 'Sessions')}
          </h3>
          <div className="flex items-center gap-1.5">
            <Checkbox
              id={sensitiveLabelId}
              checked={showSensitive}
              aria-describedby={sensitiveWarningId}
              onCheckedChange={(value) => setShowSensitive(value === true)}
            />
            <label htmlFor={sensitiveLabelId} className="text-xs text-muted-foreground">
              {translate(
                'auto.components.steward.steward.project.detail.showSensitive',
                'Show commands and environment'
              )}
            </label>
          </div>
        </div>
        <p id={sensitiveWarningId} className="text-[11px] text-status-warning-text">
          {translate(
            'auto.components.steward.steward.project.detail.sensitiveWarning',
            'May contain prompts and secrets'
          )}
        </p>
        {runs.length === 0 && tasks.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {translate(
              'auto.components.steward.steward.project.detail.noSessions',
              'No sessions recorded for this project yet.'
            )}
          </p>
        ) : (
          <StewardTaskSessions
            runs={runs}
            tasks={tasks}
            outcomes={outcomes}
            decisions={decisions}
            tasksFailed={tasksFailed}
            outcomesFailed={outcomesFailed}
            showSensitive={showSensitive}
            sensitiveRuns={sensitiveRuns}
          />
        )}
      </section>

      <section aria-labelledby={historyLabelId} className="space-y-2">
        <h3 id={historyLabelId} className="text-xs font-semibold uppercase tracking-wide">
          {translate('auto.components.steward.steward.project.detail.history', 'History')}
        </h3>
        {timeline.length === 0 && events.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {translate(
              'auto.components.steward.steward.project.detail.noHistory',
              'Nothing recorded for this project yet.'
            )}
          </p>
        ) : (
          <ol role="list" className="space-y-1.5">
            {timeline.map((entry) => (
              <li key={entry.key} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
                <time className="text-muted-foreground" dateTime={new Date(entry.at).toISOString()}>
                  {formatLedgerTime(entry.at)}
                </time>
                <span
                  className={cn(
                    'rounded px-1.5 py-0.5 font-mono text-[10px]',
                    entry.source === 'project'
                      ? 'bg-muted text-muted-foreground'
                      : 'bg-primary/10 text-primary'
                  )}
                >
                  {entry.source === 'project'
                    ? translate(
                        'auto.components.steward.steward.project.detail.sourceProject',
                        'project'
                      )
                    : translate('auto.components.steward.steward.project.detail.sourceRun', 'run')}
                </span>
                <span className="font-medium">{timelineEntryLabel(entry)}</span>
                <span className="min-w-0 break-all text-muted-foreground">
                  {timelineEntryDetail(entry)}
                </span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </article>
  )
}

function useStewardSensitiveRuns(
  projectId: string,
  runs: readonly StewardRunView[],
  showSensitive: boolean
): ReadonlyMap<string, StewardRunView> {
  const [rows, setRows] = useState<ReadonlyMap<string, StewardRunView>>(EMPTY_SENSITIVE_RUNS)
  // A signature, not the array identity: the hook hands back a fresh array on every read, but only a
  // changed set of sessions needs the opt-in read repeated.
  const runsSignature = runs.map((run) => `${run.id}:${String(run.updatedAt)}`).join('|')
  useEffect(() => {
    if (!showSensitive) {
      setRows(EMPTY_SENSITIVE_RUNS)
      return
    }
    let cancelled = false
    window.api.steward
      .listRuns({ projectId, includeSensitive: true })
      .then((result) => {
        if (cancelled) {
          return
        }
        // A failed read leaves the map empty: each row then says it has no data, never blank space.
        if ('error' in result) {
          setRows(EMPTY_SENSITIVE_RUNS)
          return
        }
        setRows(new Map(result.runs.map((run) => [run.id, run])))
      })
      .catch(() => {
        if (!cancelled) {
          setRows(EMPTY_SENSITIVE_RUNS)
        }
      })
    return () => {
      cancelled = true
    }
  }, [showSensitive, projectId, runsSignature])
  return rows
}

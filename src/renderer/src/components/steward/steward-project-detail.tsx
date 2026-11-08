import { Checkbox } from '@/components/ui/checkbox'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { useEffect, useId, useMemo, useState } from 'react'
import type React from 'react'
import type {
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import { timelineEntryDetail, timelineEntryLabel } from './steward-history-copy'
import {
  buildProjectTimeline,
  exitReasonLabel,
  formatLedgerRunAnchor,
  formatLedgerTime,
  runStateLabel
} from './steward-ledger-model'
import { StewardPermissionSelect } from './steward-permission-select'
import { StewardProjectNote } from './steward-project-note'

const EMPTY_SENSITIVE_RUNS: ReadonlyMap<string, StewardRunView> = new Map()

/** The ledger writes `endedAt` whenever a run ends, so it — not a state list — proves an exit. */
function runExitLine(run: StewardRunView): string {
  if (run.endedAt !== null) {
    return exitReasonLabel(run.exit)
  }
  if (run.state === 'needs-human') {
    return translate(
      'auto.components.steward.steward.project.detail.exitJudged',
      'The ledger stopped this session and recorded no exit'
    )
  }
  return translate(
    'auto.components.steward.steward.project.detail.exitPending',
    'Still running; no exit yet'
  )
}

function runStateChipClass(state: StewardRunView['state']): string {
  if (state === 'failed' || state === 'needs-human') {
    return 'bg-destructive/10 text-destructive'
  }
  if (state === 'running' || state === 'recovering' || state === 'launching') {
    return 'bg-primary/10 text-primary'
  }
  return 'bg-muted text-muted-foreground'
}

/** Only ever fed the opt-in read; the hook's rows carry no sensitive fields by contract (D-M2-4). */
function SensitiveRunFields({ run }: { run: StewardRunView | undefined }): React.JSX.Element {
  if (!run) {
    return (
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.steward.steward.project.detail.sensitivePending',
          'Commands and environment not loaded for this session.'
        )}
      </p>
    )
  }
  const environment = Object.entries(run.agentEnv ?? {})
  if (!run.agentCommand && !run.agentArgs && environment.length === 0) {
    return (
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.steward.steward.project.detail.sensitiveEmpty',
          'No command or environment recorded for this session.'
        )}
      </p>
    )
  }
  return (
    <dl className="space-y-1 rounded-md bg-muted/40 p-2 font-mono text-[11px] leading-4">
      {run.agentCommand ? (
        <div className="flex gap-2">
          <dt className="shrink-0 text-muted-foreground">
            {translate('auto.components.steward.steward.project.detail.command', 'Command')}
          </dt>
          <dd className="min-w-0 break-all">
            <code>{run.agentCommand}</code>
          </dd>
        </div>
      ) : null}
      {run.agentArgs ? (
        <div className="flex gap-2">
          <dt className="shrink-0 text-muted-foreground">
            {translate('auto.components.steward.steward.project.detail.arguments', 'Arguments')}
          </dt>
          <dd className="min-w-0 break-all">
            <code>{run.agentArgs}</code>
          </dd>
        </div>
      ) : null}
      {environment.length > 0 ? (
        <div className="flex gap-2">
          <dt className="shrink-0 text-muted-foreground">
            {translate('auto.components.steward.steward.project.detail.environment', 'Environment')}
          </dt>
          <dd className="min-w-0 space-y-0.5">
            {environment.map(([name, value]) => (
              <div key={name} className="break-all">
                <code>
                  {name}={value}
                </code>
              </div>
            ))}
          </dd>
        </div>
      ) : null}
    </dl>
  )
}

function RunRow({
  run,
  showSensitive,
  sensitiveRun
}: {
  run: StewardRunView
  showSensitive: boolean
  sensitiveRun: StewardRunView | undefined
}): React.JSX.Element {
  return (
    <li className="space-y-1 rounded-md border border-border/60 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-[11px] font-medium',
            runStateChipClass(run.state)
          )}
        >
          {runStateLabel(run.state)}
        </span>
        <span className="text-xs text-muted-foreground">
          {translate(
            'auto.components.steward.steward.project.detail.startedAt',
            'Started {{value0}}',
            { value0: formatLedgerTime(run.startedAt) }
          )}
        </span>
      </div>
      <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
        <span>{formatLedgerRunAnchor(run)}</span>
        <span>
          {translate(
            'auto.components.steward.steward.project.detail.lastActivity',
            'Last activity {{value0}}',
            { value0: formatLedgerTime(run.updatedAt) }
          )}
        </span>
      </p>
      <p className="text-xs text-muted-foreground">
        {translate('auto.components.steward.steward.project.detail.exitLine', 'Exit: {{value0}}', {
          value0: runExitLine(run)
        })}
      </p>
      {showSensitive ? <SensitiveRunFields run={sensitiveRun} /> : null}
    </li>
  )
}

export function StewardProjectDetail({
  project,
  displayName,
  runs,
  events,
  onChanged
}: {
  project: StewardProjectView
  displayName: string
  runs: readonly StewardRunView[]
  events: readonly StewardProjectEventView[]
  /** Re-read the ledger after a write so the pane shows what was recorded. */
  onChanged: () => void
}): React.JSX.Element {
  const sessionsLabelId = useId()
  const historyLabelId = useId()
  const sensitiveLabelId = useId()
  const sensitiveWarningId = useId()
  const [showSensitive, setShowSensitive] = useState(false)
  const [sensitiveRuns, setSensitiveRuns] =
    useState<ReadonlyMap<string, StewardRunView>>(EMPTY_SENSITIVE_RUNS)
  const timeline = useMemo(() => buildProjectTimeline(runs, events), [runs, events])
  // A signature, not the array identity: the hook hands back a fresh array on every read, but only a
  // changed set of sessions needs the opt-in read repeated.
  const runsSignature = runs.map((run) => `${run.id}:${String(run.updatedAt)}`).join('|')

  // R12: the hook's rows never carry command/env; only this explicit opt-in does (D-M2-4).
  useEffect(() => {
    if (!showSensitive) {
      setSensitiveRuns(EMPTY_SENSITIVE_RUNS)
      return
    }
    let cancelled = false
    window.api.steward
      .listRuns({ projectId: project.id, includeSensitive: true })
      .then((result) => {
        if (cancelled) {
          return
        }
        // A failed read leaves the map empty: each row then says it has no data, never blank space.
        if ('error' in result) {
          setSensitiveRuns(EMPTY_SENSITIVE_RUNS)
          return
        }
        setSensitiveRuns(new Map(result.runs.map((run) => [run.id, run])))
      })
      .catch(() => {
        if (!cancelled) {
          setSensitiveRuns(EMPTY_SENSITIVE_RUNS)
        }
      })
    return () => {
      cancelled = true
    }
  }, [showSensitive, project.id, runsSignature])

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
        {runs.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {translate(
              'auto.components.steward.steward.project.detail.noSessions',
              'No sessions recorded for this project yet.'
            )}
          </p>
        ) : (
          <ul role="list" className="space-y-1.5">
            {runs.map((run) => (
              <RunRow
                key={run.id}
                run={run}
                showSensitive={showSensitive}
                sensitiveRun={sensitiveRuns.get(run.id)}
              />
            ))}
          </ul>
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

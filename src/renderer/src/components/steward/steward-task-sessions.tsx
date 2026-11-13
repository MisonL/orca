import { useId } from 'react'
import type React from 'react'
import type {
  StewardDecisionView,
  StewardRunOutcomeView,
  StewardRunView,
  StewardTaskView
} from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { exitReasonLabel, formatLedgerRunAnchor, formatLedgerTime } from './steward-ledger-model'
import {
  groupProjectSessions,
  runAttemptLabel,
  runOutcomeLabel,
  runOutcomeNote,
  runPermissionLabel,
  taskAcceptedLabel,
  taskSummaryLabel
} from './steward-task-model'

/**
 * The ledger by task (§6.3, R11B-8): the "Sessions" section's two blocks — one per task, each listing
 * its attempts oldest first, and one for sessions nobody dispatched. The two never mix: a session is
 * a task's attempt exactly when its `taskId` names a task (`groupProjectSessions`), so a session a
 * person started for some other task is listed under "undispatched", with the task's own name kept
 * out of it.
 *
 * Every fact here is read-only (R11B-7). A completion word comes from the run's conclusion only
 * (§6.5), and the permission a run actually ran with is shown beside the project's level, never
 * instead of it.
 */

function runChipClass(tone: 'done' | 'exited' | 'open', state: StewardRunView['state']): string {
  if (tone === 'done') {
    return 'bg-status-success-background text-status-success'
  }
  if (state === 'failed' || state === 'needs-human') {
    return 'bg-destructive/10 text-destructive'
  }
  if (tone === 'open') {
    return 'bg-primary/10 text-primary'
  }
  return 'bg-muted text-muted-foreground'
}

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

export function TaskRunRow({
  run,
  attempt,
  outcome,
  permission,
  outcomeFailed,
  showSensitive,
  sensitiveRun
}: {
  run: StewardRunView
  /** "Attempt N", or the same with the broken-chain note when `attemptOf` leads outside the chain. */
  attempt: string
  outcome: StewardRunOutcomeView | undefined
  permission: string
  /** The outcome read failed: the row says so instead of calling the run "not done". */
  outcomeFailed: boolean
  showSensitive: boolean
  sensitiveRun: StewardRunView | undefined
}): React.JSX.Element {
  const label = runOutcomeLabel(run, outcome)
  const note = runOutcomeNote(outcome)
  return (
    <li className="space-y-1 rounded-md border border-border/60 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-[11px] font-medium',
            runChipClass(label.tone, run.state)
          )}
        >
          {label.text}
        </span>
        <span className="text-xs text-muted-foreground">{attempt}</span>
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
        {/* §2.3: the one conclusion a person must act on is stated; "Done" is the chip above. */}
        {note === null ? null : <span>{note}</span>}
      </p>
      <p className="text-xs text-muted-foreground">{permission}</p>
      <p className="text-xs text-muted-foreground">
        {translate('auto.components.steward.steward.project.detail.exitLine', 'Exit: {{value0}}', {
          value0: runExitLine(run)
        })}
      </p>
      {outcomeFailed ? (
        <p className="text-[11px] text-status-warning-text">
          {translate(
            'auto.components.steward.steward.project.detail.outcomesUnread',
            'Conclusions could not be read, so this session is not called done.'
          )}
        </p>
      ) : null}
      {showSensitive ? <SensitiveRunFields run={sensitiveRun} /> : null}
    </li>
  )
}

export function TaskChainRow({
  task,
  runs,
  outcomes,
  decisions,
  outcomesFailed,
  showSensitive,
  sensitiveRuns
}: {
  task: StewardTaskView
  runs: StewardRunView[]
  outcomes: ReadonlyMap<string, StewardRunOutcomeView>
  decisions: readonly StewardDecisionView[]
  outcomesFailed: boolean
  showSensitive: boolean
  sensitiveRuns: ReadonlyMap<string, StewardRunView>
}): React.JSX.Element {
  const chain = { task, runs }
  return (
    <li className="space-y-1.5 rounded-md border border-border/60 p-2">
      <div className="space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">{taskSummaryLabel(task)}</span>
          <span className="text-[11px] text-muted-foreground">
            {taskAcceptedLabel(runs, outcomes)}
          </span>
        </div>
        <p className="text-[11px] text-muted-foreground">
          {translate(
            'auto.components.steward.steward.project.detail.taskAttempts',
            '{{value0}} attempts per the session list · {{value1}} counted by the ledger',
            { value0: runs.length, value1: task.attemptCount }
          )}
        </p>
      </div>
      <ol className="space-y-1.5">
        {runs.map((run) => (
          <TaskRunRow
            key={run.id}
            run={run}
            attempt={runAttemptLabel(run, chain)}
            outcome={outcomes.get(run.id)}
            permission={runPermissionLabel(run, decisions)}
            outcomeFailed={outcomesFailed}
            showSensitive={showSensitive}
            sensitiveRun={sensitiveRuns.get(run.id)}
          />
        ))}
      </ol>
    </li>
  )
}

export function StewardTaskSessions({
  runs,
  tasks,
  outcomes,
  decisions,
  tasksFailed,
  outcomesFailed,
  showSensitive,
  sensitiveRuns
}: {
  /** The project's sessions — the display window, already newest first. */
  runs: readonly StewardRunView[]
  tasks: readonly StewardTaskView[]
  outcomes: ReadonlyMap<string, StewardRunOutcomeView>
  decisions: readonly StewardDecisionView[]
  tasksFailed: boolean
  outcomesFailed: boolean
  showSensitive: boolean
  sensitiveRuns: ReadonlyMap<string, StewardRunView>
}): React.JSX.Element {
  const taskLabelId = useId()
  const undispatchedLabelId = useId()
  const groups = groupProjectSessions(runs, tasks)
  return (
    <>
      <div className="space-y-1.5">
        <h4 id={taskLabelId} className="text-xs font-medium">
          {translate('auto.components.steward.steward.project.detail.byTask', 'By task')}
        </h4>
        {tasksFailed ? (
          <p className="text-xs text-status-warning-text">
            {translate(
              'auto.components.steward.steward.project.detail.tasksUnread',
              'Task information could not be read; sessions are listed below as undispatched.'
            )}
          </p>
        ) : null}
        {groups.attempts.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {tasksFailed
              ? null
              : translate(
                  'auto.components.steward.steward.project.detail.noTasks',
                  'No task has run in this project yet.'
                )}
          </p>
        ) : (
          <ul role="list" aria-labelledby={taskLabelId} className="space-y-2">
            {groups.attempts.map((chain) => (
              <TaskChainRow
                key={chain.task.id}
                task={chain.task}
                runs={chain.runs}
                outcomes={outcomes}
                decisions={decisions}
                outcomesFailed={outcomesFailed}
                showSensitive={showSensitive}
                sensitiveRuns={sensitiveRuns}
              />
            ))}
          </ul>
        )}
      </div>
      <div className="space-y-1.5">
        <h4 id={undispatchedLabelId} className="text-xs font-medium">
          {translate(
            'auto.components.steward.steward.project.detail.undispatched',
            'Undispatched sessions'
          )}
        </h4>
        {groups.undispatched.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {translate(
              'auto.components.steward.steward.project.detail.noUndispatched',
              'Every session belongs to a task.'
            )}
          </p>
        ) : (
          <ul role="list" aria-labelledby={undispatchedLabelId} className="space-y-1.5">
            {groups.undispatched.map((run) => (
              <TaskRunRow
                key={run.id}
                run={run}
                attempt={translate(
                  'auto.components.steward.steward.project.detail.notADispatchedAttempt',
                  'No dispatched task'
                )}
                outcome={outcomes.get(run.id)}
                permission={translate(
                  'auto.components.steward.steward.project.detail.permissionNotApplicable',
                  'This session ran with: not dispatched by the steward'
                )}
                outcomeFailed={outcomesFailed}
                showSensitive={showSensitive}
                sensitiveRun={sensitiveRuns.get(run.id)}
              />
            ))}
          </ul>
        )}
      </div>
    </>
  )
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

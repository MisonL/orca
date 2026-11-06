/**
 * Pure ledger-pane rules: project order, display names, the detail timeline and the tier copy.
 *
 * Ordering lives here because the ledger has no project `updatedAt` column (§8): a project is as
 * recent as its newest session or its newest project event. The timeline (R11) mixes the project's
 * own events with one anchor per run lifecycle edge — never a per-run `getRun`, which would be N+1
 * and would pull the prompt payloads the view must not read by default (D-M2-4).
 */
import type {
  StewardPermissionLevel,
  StewardProjectEventKind,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import type { TerminalExitCause } from '../../../../shared/terminal/pty/lifecycle/terminal-exit-cause'
import { splitWorktreeIdForFilesystem } from '../../../../shared/worktree/id'
import { basename, dirname } from '@/lib/path'
import { getIntlLocale, translate } from '@/i18n/i18n'

const NAME_SEPARATOR = '/'

export type StewardLedgerProject = {
  project: StewardProjectView
  /** This project's sessions, most recently active first. */
  runs: StewardRunView[]
  /** This project's own events, in ledger order. */
  events: readonly StewardProjectEventView[]
  /** §6.8: the worktree path's basename, widened to its parent folder when two projects share it. */
  displayName: string
  /** When the project last did anything; 0 for a project with no sessions and no events. */
  lastActivityAt: number
}

/** The worktree path a project id was derived from, or null when the id carries no path. */
function worktreePathOf(worktreeId: string): string | null {
  const path = splitWorktreeIdForFilesystem(worktreeId)
    ?.worktreePath.trim()
    .replace(/[\\/]+$/, '')
  return path ? path : null
}

/** §6.8: the name comes from the worktree path, never from `steward_tasks.goal` ('手动会话'). */
export function projectDisplayName(worktreeId: string): string {
  const path = worktreePathOf(worktreeId)
  return path === null ? worktreeId : basename(path)
}

export function projectLastActivityAt(
  runs: readonly Pick<StewardRunView, 'updatedAt'>[],
  events: readonly Pick<StewardProjectEventView, 'at'>[]
): number {
  let latest = 0
  for (const run of runs) {
    latest = Math.max(latest, run.updatedAt)
  }
  for (const event of events) {
    latest = Math.max(latest, event.at)
  }
  return latest
}

/** Projects by recent activity, each with its sessions (newest first) and its own events. */
export function buildLedgerProjects(
  projects: readonly StewardProjectView[],
  runs: readonly StewardRunView[],
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
): StewardLedgerProject[] {
  const rows = projects.map((project) => {
    const projectRuns = runs
      .filter((run) => run.projectId === project.id)
      .toSorted((left, right) => right.updatedAt - left.updatedAt)
    const events = projectEvents[project.id] ?? []
    return {
      project,
      runs: projectRuns,
      events,
      displayName: projectDisplayName(project.worktreeId),
      lastActivityAt: projectLastActivityAt(projectRuns, events)
    }
  })
  const nameCounts = new Map<string, number>()
  for (const row of rows) {
    nameCounts.set(row.displayName, (nameCounts.get(row.displayName) ?? 0) + 1)
  }
  return rows
    .map((row) => {
      if ((nameCounts.get(row.displayName) ?? 0) < 2) {
        return row
      }
      const path = worktreePathOf(row.project.worktreeId)
      // Two '/x/app' folders are one screen full of 'app': qualify with the parent path.
      return path === null
        ? row
        : { ...row, displayName: `${dirname(path)}${NAME_SEPARATOR}${row.displayName}` }
    })
    .toSorted(
      (left, right) =>
        right.lastActivityAt - left.lastActivityAt ||
        left.project.id.localeCompare(right.project.id)
    )
}

// ---------------------------------------------------------------------------------------------
// Timeline (R11)

export type StewardTimelineEntry = {
  key: string
  at: number
  source: 'project' | 'run'
  kind: StewardProjectEventKind | 'run-started' | 'run-ended'
  projectEvent?: StewardProjectEventView
  run?: StewardRunView
}

/**
 * The project's own events plus one anchor per session lifecycle edge. A session contributes a
 * 'started' anchor always and an 'ended' anchor once `endedAt` is set; its prompt/tool/report
 * events stay behind `getRun`, which D-M2-4 only allows as an explicit opt-in.
 */
export function buildProjectTimeline(
  runs: readonly StewardRunView[],
  events: readonly StewardProjectEventView[]
): StewardTimelineEntry[] {
  const entries: StewardTimelineEntry[] = events.map((event) => ({
    key: `event:${String(event.id)}`,
    at: event.at,
    source: 'project',
    kind: event.kind,
    projectEvent: event
  }))
  for (const run of runs) {
    entries.push({
      key: `run-started:${run.id}`,
      at: run.startedAt,
      source: 'run',
      kind: 'run-started',
      run
    })
    if (run.endedAt !== null) {
      entries.push({
        key: `run-ended:${run.id}`,
        at: run.endedAt,
        source: 'run',
        kind: 'run-ended',
        run
      })
    }
  }
  // R12: (at DESC, id DESC). The two streams have different id domains, so a mixed tie falls back
  // to the key's string order — deterministic, never the map's insertion accident.
  return entries.toSorted(compareTimelineEntries)
}

function compareTimelineEntries(left: StewardTimelineEntry, right: StewardTimelineEntry): number {
  if (left.at !== right.at) {
    return right.at - left.at
  }
  const leftId = left.projectEvent?.id
  const rightId = right.projectEvent?.id
  if (leftId !== undefined && rightId !== undefined) {
    return rightId - leftId
  }
  return left.key < right.key ? 1 : left.key > right.key ? -1 : 0
}

// ---------------------------------------------------------------------------------------------
// Display copy

export function formatLedgerTime(at: number): string {
  return new Date(at).toLocaleString(getIntlLocale(), { dateStyle: 'short', timeStyle: 'medium' })
}

export function formatLedgerRunAnchor(run: StewardRunView): string {
  return basename(run.cwd) || run.cwd
}

export function runStateLabel(state: StewardRunView['state']): string {
  switch (state) {
    case 'launching':
      return translate(
        'auto.components.steward.steward.ledger.model.runStateLaunching',
        'Launching'
      )
    case 'running':
      return translate('auto.components.steward.steward.ledger.model.runStateRunning', 'Running')
    case 'recovering':
      return translate(
        'auto.components.steward.steward.ledger.model.runStateRecovering',
        'Recovering'
      )
    case 'finished':
      return translate('auto.components.steward.steward.ledger.model.runStateFinished', 'Finished')
    case 'failed':
      return translate('auto.components.steward.steward.ledger.model.runStateFailed', 'Failed')
    case 'needs-human':
      return translate(
        'auto.components.steward.steward.ledger.model.runStateNeedsHuman',
        'Needs a person'
      )
    case 'archived':
      return translate('auto.components.steward.steward.ledger.model.runStateArchived', 'Archived')
  }
}

/** The exit cause in words. One switch serves both `run.exit` and a `launch-failed` payload. */
export function exitCauseLabel(cause: TerminalExitCause): string {
  if (cause.kind === 'operator_close') {
    return translate('auto.components.steward.steward.ledger.model.exitClosed', 'Closed by request')
  }
  if (cause.kind === 'signaled') {
    return translate(
      'auto.components.steward.steward.ledger.model.exitSignaled',
      'Killed by signal {{value0}}',
      { value0: cause.signal }
    )
  }
  if (cause.kind === 'exited') {
    return translate(
      'auto.components.steward.steward.ledger.model.exitExited',
      'Exited with code {{value0}}',
      { value0: cause.exitCode }
    )
  }
  return cause.reason === 'stop_unverified'
    ? translate(
        'auto.components.steward.steward.ledger.model.exitStopUnverified',
        'Stop requested, exit never confirmed'
      )
    : translate(
        'auto.components.steward.steward.ledger.model.exitUnreported',
        'Ended without a reported cause'
      )
}

/** The exit code as evidence; the launch-failure payload carries none, so callers skip it there. */
export function exitCodeLabel(code: number): string {
  return translate(
    'auto.components.steward.steward.ledger.model.exitCodeSuffix',
    '(exit code {{value0}})',
    { value0: code }
  )
}

/** The exit cause in words, read from the `run.exit` projection — never from an event payload. */
export function exitReasonLabel(exit: StewardRunView['exit']): string {
  if (exit === null) {
    return translate('auto.components.steward.steward.ledger.model.exitUnknown', 'No exit recorded')
  }
  // `exited` already names the code; the other causes carry it as a parenthetical.
  return exit.cause.kind === 'exited'
    ? exitCauseLabel(exit.cause)
    : `${exitCauseLabel(exit.cause)} ${exitCodeLabel(exit.code)}`
}

export function permissionLevelLabel(level: StewardPermissionLevel): string {
  switch (level) {
    case 'restricted':
      return translate('auto.components.steward.steward.ledger.model.levelRestricted', 'Restricted')
    case 'standard':
      return translate('auto.components.steward.steward.ledger.model.levelStandard', 'Standard')
    case 'full':
      return translate('auto.components.steward.steward.ledger.model.levelFull', 'Full access')
  }
}

/** D-M2-1: only the restricted tier carries the attended-only warning. */
export function permissionLevelHint(level: StewardPermissionLevel): string | null {
  return level === 'restricted'
    ? translate(
        'auto.components.steward.steward.ledger.model.restrictedAttended',
        'For attended use; restrictions are not enforced unattended'
      )
    : null
}

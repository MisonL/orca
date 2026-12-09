/**
 * The three tab bodies of the steward page (接班会 / 项目台账 / 待你拍板), kept out of
 * `StewardPage.tsx` so the shell stays inside its line budget — the same split rationale as
 * `steward-tabs.tsx`. The pane props' JSDoc explains why each read arrives from the page.
 */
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
import type { StewardBudgetBasis } from '../../../../shared/steward-run-list-view-types'
import { StewardBriefingPane } from './steward-briefing-pane'
import { StewardDecisionsPane } from './steward-decisions-pane'
import { StewardLedgerPane } from './steward-ledger-pane'
import { StewardOutcomesPane } from './StewardOutcomesPane'
import { StewardSuggestionsPane } from './steward-suggestions-pane'
import { StewardLedgerEmptyState } from './steward-states'
import { buildLedgerProjects } from './steward-ledger-model'
import { mergePendingProjectEvents, mergePendingRuns, RUNS_LIMIT } from './steward-ledger-read'
import type { StewardTab } from './steward-view-types'

export function StewardBody({
  tab,
  hasData,
  projects,
  runs,
  projectEvents,
  pendingRuns,
  pendingProjectEvents,
  tasks,
  tasksFailed,
  outcomes,
  outcomesFailed,
  schedules,
  schedulesFailed,
  unpricedEndedRuns,
  budgetBasis,
  lastSeenAt,
  lastSeenReadFailed,
  decisions,
  decisionsReadFailed,
  highlightFirstDecision,
  onChanged,
  refreshKey,
  onStartSuggestion
}: {
  tab: StewardTab
  hasData: boolean
  projects: readonly StewardProjectView[]
  runs: readonly StewardRunView[]
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  pendingRuns: readonly StewardRunView[]
  pendingProjectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  /** §6.3 / R11B-9: the task view's rows, read once by `useStewardLedger` with the runs. */
  tasks: readonly StewardTaskView[]
  tasksFailed: boolean
  outcomes: Readonly<Record<string, StewardRunOutcomeView>>
  outcomesFailed: boolean
  /** §5.4: the timers, read once with everything else; a failed read is its own flag. */
  schedules: readonly StewardScheduleView[]
  schedulesFailed: boolean
  unpricedEndedRuns: number
  /** §9: the basis the judging host recorded; null when none was recorded. */
  budgetBasis: StewardBudgetBasis | null
  lastSeenAt: number | null
  lastSeenReadFailed: boolean
  decisions: readonly StewardDecisionView[]
  decisionsReadFailed: boolean
  highlightFirstDecision: boolean
  onChanged: () => void
  /** The ledger's change signal, so 成果段 re-reads with everything else. */
  refreshKey: unknown
  /** M5 §4.7: 开始 on a suggestion — the page pre-fills the compose with the store's ask. */
  onStartSuggestion: (goal: string) => void
}): React.JSX.Element {
  if (tab === 'ledger') {
    return hasData ? (
      <StewardLedgerPane
        projects={projects}
        runs={runs}
        projectEvents={projectEvents}
        tasks={tasks}
        tasksFailed={tasksFailed}
        outcomes={outcomes}
        outcomesFailed={outcomesFailed}
        decisions={decisions}
        schedules={schedules}
        schedulesFailed={schedulesFailed}
        // The pane lists "the most recent sessions", so it must say when that is not the whole
        // ledger: the window is a display limit, and honesty about it is §5's recomputability.
        runsTruncated={runs.length >= RUNS_LIMIT}
        onChanged={onChanged}
      />
    ) : (
      <StewardLedgerEmptyState />
    )
  }
  if (tab === 'decisions') {
    // §2.1: the decisions list is built from the uncapped pending set, with the window rows folded
    // in so the newest copy of a row wins. Answering never depends on a display limit.
    const decisionRuns = mergePendingRuns(runs, pendingRuns)
    const decisionProjectEvents = mergePendingProjectEvents(projectEvents, pendingProjectEvents)
    // The pane owns its own empty state, because "nothing needs you" and "nothing left to undo" are
    // two different screens: the recently-handled list has to stay reachable with nothing pending.
    return (
      <StewardDecisionsPane
        projects={projects}
        runs={decisionRuns}
        projectEvents={decisionProjectEvents}
        decisions={decisions}
        highlightFirst={highlightFirstDecision}
        onChanged={onChanged}
      />
    )
  }
  // 成果段 first (§10: what the steward produced, above everything else). It renders nothing when
  // there is no produced work, so the briefing's silence rule still governs an empty ledger.
  const ledgerProjects = buildLedgerProjects(projects, runs, projectEvents)
  const projectName = (projectId: string): string =>
    ledgerProjects.find((row) => row.project.id === projectId)?.displayName ?? projectId
  // No empty state on briefing (§7.4: health is silence): the pane renders nothing to say nothing.
  return (
    <>
      <StewardOutcomesPane refreshKey={refreshKey} projectName={projectName} />
      <StewardSuggestionsPane
        refreshKey={refreshKey}
        projectName={projectName}
        onStart={onStartSuggestion}
      />
      <StewardBriefingPane
        runs={runs}
        projectEvents={projectEvents}
        // §2.1: "still waiting" is counted from the whole ledger, not from the display window.
        pendingRuns={pendingRuns}
        pendingProjectEvents={pendingProjectEvents}
        lastSeenAt={lastSeenAt}
        decisions={decisions}
        unpricedEndedRuns={unpricedEndedRuns}
        budgetBasis={budgetBasis}
        // §7.4: a log that could not be read is named beside the briefing's own failure.
        anchorReadFailed={lastSeenReadFailed || decisionsReadFailed}
      />
    </>
  )
}

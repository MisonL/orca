import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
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
import {
  StewardLedgerEmptyState,
  StewardPageErrorBanner,
  StewardPageSkeleton
} from './steward-states'
import { StewardBriefingPane } from './steward-briefing-pane'
import { StewardDecisionsPane } from './steward-decisions-pane'
import { StewardLedgerPane } from './steward-ledger-pane'
import { StewardMessageComposer } from './steward-message-composer'
import { StewardSettingsPane } from './steward-budget-setting'
import { StewardOutcomesPane } from './StewardOutcomesPane'
import { StewardRemotePane } from './StewardRemotePane'
import { StewardSourcePicker } from './steward-source-picker'
import {
  persistedStewardSourceOf,
  resolveStoredStewardSource,
  stewardRemoteSourceOf
} from './steward-remote-source'
import { StewardTabs } from './steward-tabs'
import { buildLedgerProjects } from './steward-ledger-model'
import { mergePendingProjectEvents, mergePendingRuns, RUNS_LIMIT } from './steward-ledger-read'
import { countPending, isStewardTab, type StewardTab } from './steward-view-types'
import { useStewardLedger } from './use-steward-ledger'
import { useStewardTabCycleKeys } from './use-steward-keyboard'

export default function StewardPage(): React.JSX.Element {
  const ledger = useStewardLedger()
  // §6.4: which steward this page shows. The desktop always runs its own (see `main-process-ready`),
  // so the choice is never inferred from "has a ledger" — it is named here, and the local view is
  // untouched while a remote one is shown.
  const remoteEnvironments = useAppStore((s) => s.runtimeEnvironments)
  const [remoteSource, setRemoteSource] = useState<string | null>(null)
  // §6.4: the pick is remembered across openings (the same `ui.set` the tab uses). The stored id is
  // kept even when its environment is gone, so a pairing that comes back finds the choice intact;
  // what the page *shows* is resolved against the catalog on every render.
  const [storedSource, setStoredSource] = useState<unknown>(null)
  const [storedSourceRead, setStoredSourceRead] = useState(false)
  const selectSource = useCallback((next: string | null) => {
    setRemoteSource(next)
    window.api.ui
      .set({ stewardRemoteSource: persistedStewardSourceOf(next) })
      .catch(() => undefined)
  }, [])
  const {
    projectEvents,
    runs,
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
    loading,
    refreshing,
    error,
    refresh,
    hasData
  } = ledger
  const [tab, setTab] = useState<StewardTab>('briefing')
  // §9's budget lives in the profile; this view only reads and writes that block (no ledger write).
  const budget = useAppStore((s) => s.settings?.stewardBudget)
  const updateSettings = useAppStore((s) => s.updateSettings)
  // Settings are global, so they are a pane over the view rather than a fourth persisted tab.
  const [showSettings, setShowSettings] = useState(false)
  const [persistedTab, setPersistedTab] = useState<StewardTab | undefined>()
  const [persistedRead, setPersistedRead] = useState(false)
  const [firstReadSettled, setFirstReadSettled] = useState(false)
  const [lastSeenAt, setLastSeenAt] = useState<number | null>(null)
  const [lastSeenReadFailed, setLastSeenReadFailed] = useState(false)
  // M3 (§6.1): the router's judgements for the 接班会 log. A failed read is a banner, like the
  // anchor's — the log must not look like "the steward did nothing".
  const [decisions, setDecisions] = useState<StewardDecisionView[]>([])
  const [decisionsReadFailed, setDecisionsReadFailed] = useState(false)
  const [highlightFirstDecision, setHighlightFirstDecision] = useState(false)
  const entryDecidedRef = useRef(false)
  // The composer is drawn at the top of two tabs, so its draft and its project live here: a tab
  // switch unmounts the tab body, and what the person was typing must survive it.
  const [messageDraft, setMessageDraft] = useState('')
  const [messageProjectId, setMessageProjectId] = useState<string | null>(null)
  // §2.1: the count and the entry rule read the uncapped pending set, never the display window — an
  // old `needs-human` row must still open the view on 待你拍板.
  const pendingCount = countPending(pendingRuns, pendingProjectEvents)
  const pendingDecisionFocus = useAppStore((s) => s.pendingStewardDecisionFocus)
  const clearPendingStewardDecisionFocus = useAppStore((s) => s.clearPendingStewardDecisionFocus)

  // Why: `stewardActiveTab` is not a store field and not in the persisted-UI write baseline, so the
  // read and the write both go straight through `window.api.ui` — the same path
  // `setAutomationHostFilter` uses (see persisted-ui-write-baseline.ts). `stewardRemoteSource` is the
  // second such field and rides the same read.
  useEffect(() => {
    let cancelled = false
    window.api.ui
      .get()
      .then((ui) => {
        if (!cancelled) {
          if (isStewardTab(ui?.stewardActiveTab)) {
            setPersistedTab(ui.stewardActiveTab)
          }
          // §9: 0 means the view has never been left before, which the briefing words differently.
          setLastSeenAt(ui?.lastSeenStewardAt ?? 0)
          // §6.4: the remembered data source. It is applied in its own effect, because whether it is
          // usable depends on the environment catalog rather than on this read.
          setStoredSource(stewardRemoteSourceOf(ui?.stewardRemoteSource))
        }
      })
      .catch(() => {
        // §7.4: the briefing says it could not read the anchor rather than looking like silence.
        if (!cancelled) {
          setLastSeenReadFailed(true)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setPersistedRead(true)
          setStoredSourceRead(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  // §6.4: open on the remembered source once, after both the stored value and the catalog are in.
  // `storedSourceRead` keeps a slow catalog from letting the user's click be overwritten, because the
  // restore runs at most once and never again.
  const sourceRestoredRef = useRef(false)
  useEffect(() => {
    if (sourceRestoredRef.current || !storedSourceRead) {
      return
    }
    sourceRestoredRef.current = true
    const known = remoteEnvironments.map((environment) => environment.id)
    const restored = resolveStoredStewardSource(storedSource, known)
    if (restored !== null) {
      setRemoteSource(restored)
    }
  }, [remoteEnvironments, storedSource, storedSourceRead])

  // §9: the anchor is written when the view is left — which is exactly when this page unmounts
  // (`AppWorkspaceShell` renders it only for `activeView === 'steward'`). A write while still open
  // would erase the very window the briefing is describing.
  useEffect(() => {
    return () => {
      window.api.ui.set({ lastSeenStewardAt: Date.now() }).catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    if (!loading) {
      setFirstReadSettled(true)
    }
  }, [loading])

  // Read once per ledger change, beside the ledger read itself: `refresh` is the key the hook hands
  // to every pane after a write, and `steward:changed` reaches `useStewardLedger`, which re-reads.
  const readDecisions = useCallback(() => {
    let cancelled = false
    window.api.steward
      .listDecisions({ limit: 50 })
      .then((result) => {
        if (cancelled) {
          return
        }
        if ('error' in result) {
          setDecisionsReadFailed(true)
          return
        }
        setDecisions(result.decisions)
        setDecisionsReadFailed(false)
      })
      .catch(() => {
        if (!cancelled) {
          setDecisionsReadFailed(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => readDecisions(), [readDecisions, ledger.refreshing])

  // §7.1 entry rule: what needs a human decides the landing tab, then the persisted pick, then
  // briefing. It applies once per entry, so a later refresh never moves the user's tab.
  useEffect(() => {
    if (entryDecidedRef.current || !persistedRead || !firstReadSettled) {
      return
    }
    entryDecidedRef.current = true
    setTab(pendingCount > 0 ? 'decisions' : (persistedTab ?? 'briefing'))
  }, [pendingCount, persistedRead, persistedTab, firstReadSettled])

  // A notification click is an explicit "show me the queue", so it overrides the entry rule — and it
  // must work while the view is already open, where that rule has long since fired.
  useEffect(() => {
    if (!pendingDecisionFocus) {
      return
    }
    entryDecidedRef.current = true
    // A notification is "show me this card": a settings pane left open would swallow that jump.
    setShowSettings(false)
    setTab('decisions')
    setHighlightFirstDecision(true)
    clearPendingStewardDecisionFocus()
  }, [pendingDecisionFocus, clearPendingStewardDecisionFocus])

  const selectTab = useCallback((next: StewardTab) => {
    entryDecidedRef.current = true
    setHighlightFirstDecision(false)
    setShowSettings(false)
    setTab(next)
    window.api.ui.set({ stewardActiveTab: next }).catch(() => undefined)
  }, [])

  // §7.3: ⌥←/→ cycle the three tabs from anywhere in the view, and the pick persists like a click.
  const onTabCycleKeys = useStewardTabCycleKeys(tab, selectTab)

  // The header only claims what a settled read showed; until then it says it is still opening. While
  // a remote source is picked it names that source instead — the local ledger's state is not what is
  // on screen, and saying it here would read as a claim about the remote one.
  const statusLine =
    remoteSource !== null
      ? translate(
          'auto.components.steward.StewardPage.statusRemote',
          'Showing the steward on {{value0}}',
          {
            value0:
              remoteEnvironments.find((environment) => environment.id === remoteSource)?.name ??
              remoteSource
          }
        )
      : error
        ? translate('auto.components.steward.StewardPage.statusUnavailable', 'Ledger unavailable')
        : !firstReadSettled
          ? translate('auto.components.steward.StewardPage.statusOpening', 'Opening the ledger')
          : translate(
              'auto.components.steward.StewardPage.statusRunning',
              'Orca is running · ledger open'
            )

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden" onKeyDown={onTabCycleKeys}>
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-6 py-4">
        <h1 className="text-lg font-semibold tracking-tight">
          {translate('auto.components.steward.StewardPage.heading', 'Steward')}
        </h1>
        <p className="text-xs text-muted-foreground">{statusLine}</p>
        <div className="ml-auto">
          <StewardSourcePicker
            options={remoteEnvironments.map((environment) => ({
              id: environment.id,
              name: environment.name
            }))}
            value={remoteSource}
            onChange={selectSource}
          />
        </div>
      </header>
      {error ? (
        <StewardPageErrorBanner code={error.code} refreshing={refreshing} onRetry={refresh} />
      ) : null}
      {remoteSource !== null ? (
        <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col overflow-auto">
          <StewardRemotePane
            environmentId={remoteSource}
            environmentName={
              remoteEnvironments.find((environment) => environment.id === remoteSource)?.name ??
              remoteSource
            }
          />
        </div>
      ) : (
        <>
          <StewardTabs
            tab={tab}
            showSettings={showSettings}
            onSelect={selectTab}
            onToggleSettings={() => setShowSettings((open) => !open)}
          />
          <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col overflow-auto">
            {loading ? (
              <StewardPageSkeleton />
            ) : error && !hasData ? null : showSettings ? (
              <StewardSettingsPane
                budget={budget}
                onBudgetChange={(next) => updateSettings({ stewardBudget: next })}
              />
            ) : (
              <>
                {tab === 'briefing' || tab === 'decisions' ? (
                  <div className="px-6 pt-4">
                    <StewardMessageComposer
                      projects={ledger.projects}
                      draft={messageDraft}
                      projectId={messageProjectId}
                      onDraftChange={setMessageDraft}
                      onProjectChange={setMessageProjectId}
                    />
                  </div>
                ) : null}
                <StewardBody
                  tab={tab}
                  hasData={hasData}
                  projects={ledger.projects}
                  runs={runs}
                  projectEvents={projectEvents}
                  pendingRuns={pendingRuns}
                  pendingProjectEvents={pendingProjectEvents}
                  tasks={tasks}
                  tasksFailed={tasksFailed}
                  outcomes={outcomes}
                  outcomesFailed={outcomesFailed}
                  schedules={schedules}
                  schedulesFailed={schedulesFailed}
                  unpricedEndedRuns={unpricedEndedRuns}
                  budgetBasis={budgetBasis}
                  lastSeenAt={lastSeenAt}
                  lastSeenReadFailed={lastSeenReadFailed}
                  decisions={decisions}
                  decisionsReadFailed={decisionsReadFailed}
                  highlightFirstDecision={highlightFirstDecision}
                  onChanged={refresh}
                  refreshKey={ledger.refreshing}
                />
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function StewardBody({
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
  refreshKey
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

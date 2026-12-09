import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import type { StewardDecisionView } from '../../../../shared/steward-view-types'
import { StewardPageErrorBanner, StewardPageSkeleton } from './steward-states'
import { StewardMessageComposer } from './steward-message-composer'
import { StewardSettingsPane } from './steward-budget-setting'
import { StewardRemotePane } from './StewardRemotePane'
import { StewardSourcePicker } from './steward-source-picker'
import {
  persistedStewardSourceOf,
  resolveStoredStewardSource,
  stewardRemoteSourceOf
} from './steward-remote-source'
import { STEWARD_TAB_PANEL_ID, StewardTabs, stewardTabId } from './steward-tabs'
import { countPending, isStewardTab, type StewardTab } from './steward-view-types'
import { StewardBody } from './steward-page-body'
import { projectDisplayName } from './steward-ledger-model'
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
  // §5.2's watches live in the profile the same way; the ledger supplies the project choices.
  const github = useAppStore((s) => s.settings?.stewardGithub)
  // §5.3's IM connections are profile settings too; their secret entries live in a separate file.
  const im = useAppStore((s) => s.settings?.stewardIm)
  // M5 §4.4: 四处看看's block; the paused-project half is read from the ledger, not from here.
  const lookAround = useAppStore((s) => s.settings?.stewardLookAround)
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

  // M5 §4.7: 开始 on a suggestion pre-fills the compose and brings it into view; the suggestion
  // becomes work only when the person sends the words, so nothing is dispatched from here.
  const startSuggestion = useCallback(
    (goal: string) => {
      setMessageDraft(goal)
      selectTab('briefing')
    },
    [selectTab]
  )

  // The look block names a paused project the way the rest of the view does.
  const projectNameOf = useCallback(
    (projectId: string): string => {
      const project = ledger.projects.find((row) => row.id === projectId)
      return project === undefined ? projectId : projectDisplayName(project.worktreeId)
    },
    [ledger.projects]
  )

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
            // A source switch remounts the pane: its hook resets through an effect, and an effect
            // runs after the commit — one frame could still paint the old host's rows under the
            // new host's name. A key makes the switch itself the reset.
            key={remoteSource}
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
          <div
            role="tabpanel"
            id={STEWARD_TAB_PANEL_ID}
            aria-labelledby={stewardTabId(tab)}
            className="scrollbar-sleek flex min-h-0 flex-1 flex-col overflow-auto"
          >
            {loading ? (
              <StewardPageSkeleton />
            ) : error && !hasData ? null : showSettings ? (
              <StewardSettingsPane
                budget={budget}
                onBudgetChange={(next) => updateSettings({ stewardBudget: next })}
                github={github}
                projects={ledger.projects.map((project) => ({
                  id: project.id,
                  displayName: projectDisplayName(project.worktreeId)
                }))}
                onGithubChange={(next) => updateSettings({ stewardGithub: next })}
                im={im}
                onImChange={(next) => updateSettings({ stewardIm: next })}
                lookAround={lookAround}
                onLookAroundChange={(next) => updateSettings({ stewardLookAround: next })}
                refreshKey={ledger.refreshing}
                projectName={projectNameOf}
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
                  onStartSuggestion={startSuggestion}
                />
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}

import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type {
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import {
  StewardDecisionsEmptyState,
  StewardLedgerEmptyState,
  StewardPageErrorBanner,
  StewardPageSkeleton,
  StewardPanePlaceholder
} from './steward-states'
import { StewardLedgerPane } from './steward-ledger-pane'
import { countPending, isStewardTab, STEWARD_TABS, type StewardTab } from './steward-view-types'
import { useStewardLedger } from './use-steward-ledger'

function tabLabel(tab: StewardTab): string {
  if (tab === 'briefing') {
    return translate('auto.components.steward.StewardPage.tabBriefing', 'Briefing')
  }
  if (tab === 'ledger') {
    return translate('auto.components.steward.StewardPage.tabLedger', 'Project ledger')
  }
  return translate('auto.components.steward.StewardPage.tabDecisions', 'Needs your call')
}

/** Placeholder only: Tasks 7/8 land the real briefing and decisions panes here. */
function panePlaceholder(tab: StewardTab): string {
  if (tab === 'briefing') {
    return translate(
      'auto.components.steward.StewardPage.paneBriefing',
      'What happened since you last looked will be read here.'
    )
  }
  return translate(
    'auto.components.steward.StewardPage.paneDecisions',
    'Runs and launches waiting for a person will be listed here.'
  )
}

export default function StewardPage(): React.JSX.Element {
  const ledger = useStewardLedger()
  const { projectEvents, runs, loading, refreshing, error, refresh, hasData } = ledger
  const [tab, setTab] = useState<StewardTab>('briefing')
  const [persistedTab, setPersistedTab] = useState<StewardTab | undefined>()
  const [persistedRead, setPersistedRead] = useState(false)
  const [firstReadSettled, setFirstReadSettled] = useState(false)
  const entryDecidedRef = useRef(false)
  const pendingCount = countPending(runs, projectEvents)

  // Why: `stewardActiveTab` is not a store field and not in the persisted-UI write baseline, so the
  // read and the write both go straight through `window.api.ui` — the same path
  // `setAutomationHostFilter` uses (see persisted-ui-write-baseline.ts).
  useEffect(() => {
    let cancelled = false
    window.api.ui
      .get()
      .then((ui) => {
        if (!cancelled && isStewardTab(ui?.stewardActiveTab)) {
          setPersistedTab(ui.stewardActiveTab)
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) {
          setPersistedRead(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!loading) {
      setFirstReadSettled(true)
    }
  }, [loading])

  // §7.1 entry rule: what needs a human decides the landing tab, then the persisted pick, then
  // briefing. It applies once per entry, so a later refresh never moves the user's tab.
  useEffect(() => {
    if (entryDecidedRef.current || !persistedRead || !firstReadSettled) {
      return
    }
    entryDecidedRef.current = true
    setTab(pendingCount > 0 ? 'decisions' : (persistedTab ?? 'briefing'))
  }, [pendingCount, persistedRead, persistedTab, firstReadSettled])

  const selectTab = useCallback((next: StewardTab) => {
    entryDecidedRef.current = true
    setTab(next)
    window.api.ui.set({ stewardActiveTab: next }).catch(console.error)
  }, [])

  // The header only claims what a settled read showed; until then it says it is still opening.
  const statusLine = error
    ? translate('auto.components.steward.StewardPage.statusUnavailable', 'Ledger unavailable')
    : !firstReadSettled
      ? translate('auto.components.steward.StewardPage.statusOpening', 'Opening the ledger')
      : translate(
          'auto.components.steward.StewardPage.statusRunning',
          'Orca is running · ledger open'
        )

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-6 py-4">
        <h1 className="text-lg font-semibold tracking-tight">
          {translate('auto.components.steward.StewardPage.heading', 'Steward')}
        </h1>
        <p className="text-xs text-muted-foreground">{statusLine}</p>
      </header>
      {error ? (
        <StewardPageErrorBanner code={error.code} refreshing={refreshing} onRetry={refresh} />
      ) : null}
      <div
        role="tablist"
        aria-label={translate('auto.components.steward.StewardPage.tabsLabel', 'Steward sections')}
        className="flex shrink-0 items-end gap-1 border-b border-border px-4"
      >
        {STEWARD_TABS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => selectTab(id)}
            className={cn(
              '-mb-px border-b-2 px-3 py-2 text-sm transition-colors',
              tab === id
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            {tabLabel(id)}
          </button>
        ))}
      </div>
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col overflow-auto">
        {loading ? (
          <StewardPageSkeleton />
        ) : error && !hasData ? null : (
          <StewardBody
            tab={tab}
            hasData={hasData}
            pendingCount={pendingCount}
            projects={ledger.projects}
            runs={runs}
            projectEvents={projectEvents}
            onChanged={refresh}
          />
        )}
      </div>
    </div>
  )
}

function StewardBody({
  tab,
  hasData,
  pendingCount,
  projects,
  runs,
  projectEvents,
  onChanged
}: {
  tab: StewardTab
  hasData: boolean
  pendingCount: number
  projects: readonly StewardProjectView[]
  runs: readonly StewardRunView[]
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  onChanged: () => void
}): React.JSX.Element {
  if (tab === 'ledger') {
    return hasData ? (
      <StewardLedgerPane
        projects={projects}
        runs={runs}
        projectEvents={projectEvents}
        onChanged={onChanged}
      />
    ) : (
      <StewardLedgerEmptyState />
    )
  }
  if (tab === 'decisions') {
    return pendingCount > 0 ? (
      <StewardPanePlaceholder text={panePlaceholder('decisions')} />
    ) : (
      <StewardDecisionsEmptyState />
    )
  }
  // No empty state on briefing (§7.4: health is silence); Task 8 lands the real pane and its rule.
  return <StewardPanePlaceholder text={panePlaceholder('briefing')} />
}

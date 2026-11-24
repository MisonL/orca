/**
 * The steward page's tab strip (§7.3): the three sections, the settings gear, and the pick that
 * persists a click. Kept out of `StewardPage` so the page body stays inside its line budget.
 */
import type React from 'react'
import { Settings2 } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { STEWARD_TABS, type StewardTab } from './steward-view-types'

function tabLabel(tab: StewardTab): string {
  if (tab === 'briefing') {
    return translate('auto.components.steward.StewardPage.tabBriefing', 'Briefing')
  }
  if (tab === 'ledger') {
    return translate('auto.components.steward.StewardPage.tabLedger', 'Project ledger')
  }
  return translate('auto.components.steward.StewardPage.tabDecisions', 'Needs your call')
}

export type StewardTabsProps = {
  tab: StewardTab
  showSettings: boolean
  onSelect: (tab: StewardTab) => void
  onToggleSettings: () => void
}

export function StewardTabs({
  tab,
  showSettings,
  onSelect,
  onToggleSettings
}: StewardTabsProps): React.JSX.Element {
  return (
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
          onClick={() => onSelect(id)}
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
      <button
        type="button"
        aria-label={translate(
          'auto.components.steward.StewardPage.openSettings',
          'Steward settings'
        )}
        aria-pressed={showSettings}
        onClick={onToggleSettings}
        className={cn(
          'ml-auto -mb-px px-2 py-2 transition-colors',
          showSettings ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
        )}
      >
        <Settings2 className="size-4" aria-hidden />
      </button>
    </div>
  )
}

/**
 * The steward page's tab strip (§7.3): the three sections, the settings gear, and the pick that
 * persists a click. Kept out of `StewardPage` so the page body stays inside its line budget.
 *
 * The strip is a real ARIA tablist: every tab names the one panel `StewardPage` renders
 * (`STEWARD_TAB_PANEL_ID`), the selected tab is the list's only Tab stop, and ←/→/Home/End move
 * through it — the ⌥←/→ chord is the page-level shortcut and stays in `use-steward-keyboard`. The
 * settings gear toggles a pane, it is not a fourth section, so it sits beside the list.
 */
import type React from 'react'
import { useRef } from 'react'
import { Settings2 } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { STEWARD_TABS, type StewardTab } from './steward-view-types'

/** The id of the panel `StewardPage` renders for the selected tab; every tab's `aria-controls`. */
export const STEWARD_TAB_PANEL_ID = 'steward-tabpanel'

/** One tab's DOM id; the panel's `aria-labelledby` names the selected tab's. */
export function stewardTabId(tab: StewardTab): string {
  return `steward-tab-${tab}`
}

/** The design system's focus ring (see `ui/button.tsx`), for the strip's raw buttons. */
const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'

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
  const tabRefs = useRef(new Map<StewardTab, HTMLButtonElement>())

  // Selection and focus move together (automatic activation, the APG tablist default): the page
  // re-renders with a new selected tab, and the newly selected tab keeps the keyboard.
  const selectAndFocus = (next: StewardTab): void => {
    onSelect(next)
    tabRefs.current.get(next)?.focus()
  }

  const moveBy = (offset: number): void => {
    const index = STEWARD_TABS.indexOf(tab)
    const next = STEWARD_TABS[(index + offset + STEWARD_TABS.length) % STEWARD_TABS.length]
    if (next !== undefined) {
      selectAndFocus(next)
    }
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    // Chords (⌥←/→ and friends) belong to the page-level handler in `use-steward-keyboard`;
    // handling them here too would select the same tab twice and double the persisted write.
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return
    }
    switch (event.key) {
      case 'ArrowRight':
        event.preventDefault()
        moveBy(1)
        break
      case 'ArrowLeft':
        event.preventDefault()
        moveBy(-1)
        break
      case 'Home': {
        event.preventDefault()
        const first = STEWARD_TABS[0]
        if (first !== undefined) {
          selectAndFocus(first)
        }
        break
      }
      case 'End': {
        event.preventDefault()
        const last = STEWARD_TABS.at(-1)
        if (last !== undefined) {
          selectAndFocus(last)
        }
        break
      }
    }
  }

  return (
    <div className="flex shrink-0 items-end gap-1 border-b border-border px-4">
      <div
        role="tablist"
        aria-label={translate('auto.components.steward.StewardPage.tabsLabel', 'Steward sections')}
        onKeyDown={onKeyDown}
        className="flex items-end gap-1"
      >
        {STEWARD_TABS.map((id) => (
          <button
            key={id}
            ref={(node) => {
              if (node === null) {
                tabRefs.current.delete(id)
              } else {
                tabRefs.current.set(id, node)
              }
            }}
            type="button"
            role="tab"
            id={stewardTabId(id)}
            aria-selected={tab === id}
            aria-controls={STEWARD_TAB_PANEL_ID}
            tabIndex={tab === id ? 0 : -1}
            onClick={() => onSelect(id)}
            className={cn(
              '-mb-px border-b-2 px-3 py-2 text-sm transition-colors',
              FOCUS_RING,
              tab === id
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            {tabLabel(id)}
          </button>
        ))}
      </div>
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
          FOCUS_RING,
          showSettings ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
        )}
      >
        <Settings2 className="size-4" aria-hidden />
      </button>
    </div>
  )
}

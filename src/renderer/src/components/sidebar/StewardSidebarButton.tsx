import type React from 'react'
import { ConciergeBell } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store'
import { translate } from '@/i18n/i18n'

/** Fixed Steward entry above Tasks; the badge slot is hydrated by the Steward view once it has counts. */
export function StewardSidebarButton(): React.JSX.Element | null {
  const activeView = useAppStore((s) => s.activeView)
  const openStewardPage = useAppStore((s) => s.openStewardPage)
  const showStewardButton = useAppStore((s) => s.settings?.showStewardButton !== false)

  if (!showStewardButton) {
    return null
  }

  const stewardActive = activeView === 'steward'

  return (
    <button
      type="button"
      onClick={() => openStewardPage()}
      aria-current={stewardActive ? 'page' : undefined}
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] font-medium tracking-tight transition-colors',
        stewardActive
          ? 'bg-worktree-sidebar-accent text-worktree-sidebar-accent-foreground'
          : 'text-worktree-sidebar-foreground/60 hover:bg-worktree-sidebar-foreground/8'
      )}
    >
      <ConciergeBell
        className={cn('size-4 shrink-0', !stewardActive && 'text-worktree-sidebar-foreground/30')}
        strokeWidth={stewardActive ? 2.25 : 1.75}
      />
      <span className="flex-1">
        {translate('auto.components.sidebar.SidebarNav.steward', 'Steward')}
      </span>
      <span data-steward-badge className="hidden" />
    </button>
  )
}

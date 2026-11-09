import type React from 'react'
import { ConciergeBell } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store'
import { translate } from '@/i18n/i18n'

/**
 * Fixed Steward entry above Tasks. The badge is the "who is waiting for me" count (§6.5): it comes
 * from the ledger through the decisions predicate, not from the view being open, so it is right even
 * for someone who never opens the steward. The count itself is published into the store by the
 * resident `StewardAttentionBridge` — this button must not mount a listener of its own, because a
 * collapsed sidebar unmounts its navigation and would take the listener with it. It stays hidden
 * until a read has answered, so it never shows a zero it cannot prove.
 */
export function StewardSidebarButton(): React.JSX.Element | null {
  const activeView = useAppStore((s) => s.activeView)
  const openStewardPage = useAppStore((s) => s.openStewardPage)
  const showStewardButton = useAppStore((s) => s.settings?.showStewardButton !== false)
  const attentionCount = useAppStore((s) => s.stewardAttentionCount)

  if (!showStewardButton) {
    return null
  }

  const stewardActive = activeView === 'steward'
  const badgeCount = attentionCount ?? 0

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
      {badgeCount > 0 ? (
        // §10: the count is text, not a colour or a shape — `role="status"` gives it a name AT can
        // read out, and a live-region nudge when a decision arrives while the person is elsewhere.
        <span
          role="status"
          data-steward-badge
          className={cn('icon-superscript-count', badgeCount > 99 && 'origin-center scale-x-65')}
          data-multiple-digits={badgeCount > 9}
          aria-label={
            // R18: singular and plural are two literal keys rather than one dynamic `.one`/`.other`
            // lookup, so the localization scanner sees both spellings (same rule as the briefing).
            badgeCount === 1
              ? translate(
                  'auto.components.sidebar.StewardSidebarButton.badgeOne',
                  '{{value0}} decision waits for your call',
                  { value0: String(badgeCount) }
                )
              : translate(
                  'auto.components.sidebar.StewardSidebarButton.badge',
                  '{{value0}} decisions wait for your call',
                  { value0: String(badgeCount) }
                )
          }
        >
          {badgeCount > 99 ? '99+' : badgeCount}
        </span>
      ) : (
        <span data-steward-badge className="hidden" />
      )}
    </button>
  )
}

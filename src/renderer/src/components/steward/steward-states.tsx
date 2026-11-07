import { Files, Inbox } from 'lucide-react'
import type React from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import type { StewardViewErrorCode } from './steward-view-types'

const SKELETON_ROWS = [
  { id: 'row-1', textWidth: 'w-40', metaWidth: 'w-28' },
  { id: 'row-2', textWidth: 'w-32', metaWidth: 'w-24' },
  { id: 'row-3', textWidth: 'w-44', metaWidth: 'w-32' }
] as const

/** First load only; later refreshes keep the old rows (§7.4: no skeleton flash over live data). */
export function StewardPageSkeleton(): React.JSX.Element {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-6 pb-6 pt-3"
      // Why: aria-label on a roleless div is not exposed to screen readers.
      role="status"
      aria-busy="true"
      aria-label={translate(
        'auto.components.steward.StewardPageSkeleton.loading',
        'Loading the steward ledger'
      )}
    >
      {SKELETON_ROWS.map((row) => (
        <div key={row.id} className="flex items-center gap-3">
          <span className={cn('h-3.5 animate-pulse rounded bg-muted/60', row.textWidth)} />
          <span className="h-3.5 w-24 animate-pulse rounded bg-muted/60" />
          <span className={cn('h-3.5 animate-pulse rounded bg-muted/60', row.metaWidth)} />
        </div>
      ))}
    </div>
  )
}

/** Per-code copy: "not running" and "unreadable" need different fixes than a generic failure. */
function errorMessage(code: StewardViewErrorCode): string {
  if (code === 'steward_ledger_unavailable') {
    return translate(
      'auto.components.steward.StewardPageErrorBanner.unavailable',
      'The steward ledger is not open on this machine yet.'
    )
  }
  if (code === 'steward_ledger_unreadable') {
    return translate(
      'auto.components.steward.StewardPageErrorBanner.unreadable',
      'The steward ledger could not be read.'
    )
  }
  return translate(
    'auto.components.steward.StewardPageErrorBanner.failed',
    'The steward ledger could not be loaded.'
  )
}

/** §7.4: a read failure is a banner with the error code and a CLI check, never an empty state. */
export function StewardPageErrorBanner({
  code,
  refreshing,
  onRetry
}: {
  code: StewardViewErrorCode
  /** A read is already in flight; a second Retry would only race it. */
  refreshing: boolean
  onRetry: () => void
}): React.JSX.Element {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 border-b border-destructive/30 bg-destructive/10 px-3 py-2 md:px-6"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-xs text-destructive">{errorMessage(code)}</p>
        <p className="text-xs text-destructive/80">
          <code className="rounded bg-destructive/10 px-1 py-0.5">{code}</code>
          <span className="ml-2 font-mono">
            {translate(
              'auto.components.steward.StewardPageErrorBanner.cliHint',
              'Check it with orca steward ledger list --json'
            )}
          </span>
        </p>
      </div>
      <Button type="button" variant="outline" size="xs" disabled={refreshing} onClick={onRetry}>
        {translate('auto.components.steward.StewardPageErrorBanner.retry', 'Retry')}
      </Button>
    </div>
  )
}

/** The ledger tab's empty state: no repo has been put under the steward yet (D-M2-2). */
export function StewardLedgerEmptyState(): React.JSX.Element {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 py-5 text-center md:px-8">
      <Files className="size-8 text-muted-foreground" />
      <h2 className="text-sm font-semibold">
        {translate('auto.components.steward.StewardLedgerEmptyState.heading', 'No projects yet')}
      </h2>
      <p className="max-w-sm text-xs leading-5 text-muted-foreground">
        {translate(
          'auto.components.steward.StewardLedgerEmptyState.copy',
          'Sessions you start from a repository show up here once the steward knows the project. Remote execution environments are not part of the ledger yet (v1.1).'
        )}
      </p>
    </div>
  )
}

/** §7.4: the decisions tab has its own empty copy — it is silence, not a missing ledger. */
export function StewardDecisionsEmptyState(): React.JSX.Element {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 py-5 text-center md:px-8">
      <Inbox className="size-8 text-muted-foreground" />
      <h2 className="text-sm font-semibold">
        {translate(
          'auto.components.steward.StewardDecisionsEmptyState.heading',
          'Nothing needs your call'
        )}
      </h2>
      <p className="max-w-sm text-xs leading-5 text-muted-foreground">
        {translate(
          'auto.components.steward.StewardDecisionsEmptyState.copy',
          'Runs that stop for a person, and launches that failed before they began, will appear here.'
        )}
      </p>
    </div>
  )
}

/** Placeholder body: Tasks 6-8 replace it with the real pane content. */
export function StewardPanePlaceholder({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="flex min-h-0 flex-1 items-center px-6 py-4">
      <p className="text-sm text-muted-foreground">{text}</p>
    </div>
  )
}

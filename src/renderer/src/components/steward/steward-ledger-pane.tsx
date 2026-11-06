import { useMemo, useState } from 'react'
import type React from 'react'
import type {
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { buildLedgerProjects, formatLedgerTime } from './steward-ledger-model'
import { StewardProjectDetail } from './steward-project-detail'

/**
 * The project ledger: every project under the steward, most recent activity first (§8), with the
 * selected project's sessions and mixed history on the right (R11). Selection is local UI state;
 * the ledger stays the only source of facts.
 */
export function StewardLedgerPane({
  projects,
  runs,
  projectEvents,
  onChanged
}: {
  projects: readonly StewardProjectView[]
  runs: readonly StewardRunView[]
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  /** Re-read the ledger after a write (permission level) so the pane shows what was recorded. */
  onChanged: () => void
}): React.JSX.Element {
  const rows = useMemo(
    () => buildLedgerProjects(projects, runs, projectEvents),
    [projects, runs, projectEvents]
  )
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // Derive instead of syncing in an effect: a vanished project falls back to the freshest one.
  const selected = rows.find((row) => row.project.id === selectedId) ?? rows[0]

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 px-6 py-4 md:flex-row md:gap-6">
      <div className="md:w-56 md:shrink-0">
        <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {translate('auto.components.steward.steward.ledger.pane.projects', 'Projects')}
        </h2>
        <ul
          role="list"
          aria-label={translate(
            'auto.components.steward.steward.ledger.pane.projectsLabel',
            'Projects under the steward'
          )}
          className="space-y-1"
        >
          {rows.map((row) => {
            const isSelected = row.project.id === selected?.project.id
            return (
              <li key={row.project.id}>
                <button
                  type="button"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => setSelectedId(row.project.id)}
                  // Why: a real button already activates on Enter; this keeps selection explicit in
                  // tests and the shell's Esc/arrow keys stay with Task 9.
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      setSelectedId(row.project.id)
                    }
                  }}
                  className={cn(
                    'flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-sm transition-colors',
                    isSelected
                      ? 'bg-muted text-foreground'
                      : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
                  )}
                >
                  <span className="truncate font-medium">{row.displayName}</span>
                  <span className="text-[11px] text-muted-foreground">
                    {row.lastActivityAt === 0
                      ? translate(
                          'auto.components.steward.steward.ledger.pane.noActivity',
                          'No activity yet'
                        )
                      : formatLedgerTime(row.lastActivityAt)}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      </div>
      {selected === undefined ? null : (
        <StewardProjectDetail
          key={selected.project.id}
          project={selected.project}
          displayName={selected.displayName}
          runs={selected.runs}
          events={selected.events}
          onChanged={onChanged}
        />
      )}
    </div>
  )
}

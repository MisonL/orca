import { useCallback, useMemo, useRef, useState } from 'react'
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
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { buildLedgerProjects, formatLedgerTime } from './steward-ledger-model'
import { RUNS_LIMIT } from './steward-ledger-read'
import { StewardProjectDetail } from './steward-project-detail'
import { isEditableTarget, stewardListMove, stewardListMoveOf } from './use-steward-keyboard'

/**
 * The project ledger: every project under the steward, most recent activity first (§8), with the
 * selected project's sessions and mixed history on the right (R11). Selection is local UI state;
 * the ledger stays the only source of facts.
 *
 * The session rows are a **display window** (`RUNS_LIMIT`), not the ledger: `runsTruncated` says so
 * in words when the window is full, because a list that silently stopped at 200 would read as "this
 * is everything" (§5: the view's numbers must be recomputable). The pending set never passes
 * through this window — see `steward-ledger-read`.
 *
 * Keyboard (§7.3, Task 9): the project rows are one roving-tabindex widget — ↑/↓ move selection and
 * focus together between siblings, Enter opens the detail, and Esc inside the detail puts focus back
 * on the selected row. Fields that own their arrow keys keep them.
 */
export function StewardLedgerPane({
  projects,
  runs,
  projectEvents,
  tasks,
  tasksFailed,
  outcomes,
  outcomesFailed,
  decisions,
  schedules,
  schedulesFailed,
  runsTruncated,
  onChanged
}: {
  projects: readonly StewardProjectView[]
  runs: readonly StewardRunView[]
  projectEvents: Readonly<Record<string, readonly StewardProjectEventView[]>>
  /** R11B-1: every task, from the page's one read — never a second read in the detail (R11B-9). */
  tasks: readonly StewardTaskView[]
  tasksFailed: boolean
  /** R11B-2: the runs' conclusions by run id, from the same read. */
  outcomes: Readonly<Record<string, StewardRunOutcomeView>>
  outcomesFailed: boolean
  /** R11B-5: the recent judgements; the detail reads a run's real permission from these. */
  decisions: readonly StewardDecisionView[]
  /** M4 §5.4: every timer, from the same read; the detail shows its own project's. */
  schedules: readonly StewardScheduleView[]
  schedulesFailed: boolean
  /** True when the session window is full, so the pane must not present it as the whole ledger. */
  runsTruncated: boolean
  /** Re-read the ledger after a write (permission level) so the pane shows what was recorded. */
  onChanged: () => void
}): React.JSX.Element {
  const rows = useMemo(
    () => buildLedgerProjects(projects, runs, projectEvents),
    [projects, runs, projectEvents]
  )
  const outcomesById = useMemo(() => new Map(Object.entries(outcomes)), [outcomes])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  // Derive instead of syncing in an effect: a vanished project falls back to the freshest one.
  const selected = rows.find((row) => row.project.id === selectedId) ?? rows[0]

  const registerRow = useCallback(
    (id: string) =>
      (button: HTMLButtonElement | null): void => {
        if (button === null) {
          rowRefs.current.delete(id)
        } else {
          rowRefs.current.set(id, button)
        }
      },
    []
  )

  const selectAndFocus = useCallback((id: string): void => {
    setSelectedId(id)
    // The row already exists, so the focus change can follow the click-level handler directly.
    rowRefs.current.get(id)?.focus()
  }, [])

  const onRowKeyDown = useCallback(
    (event: React.KeyboardEvent, id: string): void => {
      // A modified arrow (⌘↑/⇧↓ …) belongs to the platform, and an editable target owns its keys.
      if (isEditableTarget(event.target) || event.altKey || event.metaKey || event.ctrlKey) {
        return
      }
      const move = stewardListMoveOf(event.key)
      if (move !== null) {
        event.preventDefault()
        const next = stewardListMove(
          rows.findIndex((row) => row.project.id === id),
          move,
          rows.length
        )
        const target = next === null ? undefined : rows[next]
        if (target !== undefined) {
          selectAndFocus(target.project.id)
        }
        return
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        selectAndFocus(id)
      }
    },
    [rows, selectAndFocus]
  )

  const selectedRowId = selected?.project.id

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-4 px-6 py-4 md:flex-row md:gap-6"
      onKeyDown={(event) => {
        // §7.3: Esc leaves the detail and lands back on the row the detail came from.
        if (event.key !== 'Escape' || selectedRowId === undefined) {
          return
        }
        if (isEditableTarget(event.target)) {
          return
        }
        event.preventDefault()
        selectAndFocus(selectedRowId)
      }}
    >
      <div className="md:w-56 md:shrink-0">
        <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {translate('auto.components.steward.steward.ledger.pane.projects', 'Projects')}
        </h2>
        {runsTruncated ? (
          // §5: the window is a display limit, so say it instead of letting the list pose as the
          // whole ledger. The pending set is unaffected — it never passes through the window.
          <p className="mb-2 text-[11px] text-status-warning-text">
            {translate(
              'auto.components.steward.steward.ledger.pane.runsTruncated',
              'Only the most recent {{value0}} sessions are listed.',
              { value0: String(RUNS_LIMIT) }
            )}
          </p>
        ) : null}
        <ul
          role="list"
          aria-label={translate(
            'auto.components.steward.steward.ledger.pane.projectsLabel',
            'Projects under the steward'
          )}
          className="space-y-1"
        >
          {rows.map((row) => {
            const isSelected = row.project.id === selectedRowId
            return (
              <li key={row.project.id}>
                <button
                  ref={registerRow(row.project.id)}
                  type="button"
                  data-steward-project-row={row.project.id}
                  aria-current={isSelected ? 'true' : undefined}
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => setSelectedId(row.project.id)}
                  onKeyDown={(event) => onRowKeyDown(event, row.project.id)}
                  className={cn(
                    'flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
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
          tasks={tasks.filter((task) => task.projectId === selected.project.id)}
          outcomes={outcomesById}
          decisions={decisions}
          schedules={schedules.filter((schedule) => schedule.projectId === selected.project.id)}
          schedulesFailed={schedulesFailed}
          tasksFailed={tasksFailed}
          outcomesFailed={outcomesFailed}
          onChanged={onChanged}
        />
      )}
    </div>
  )
}

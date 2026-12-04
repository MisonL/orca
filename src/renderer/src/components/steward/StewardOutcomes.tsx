/**
 * 成果段 (design §10, M4 Task 1): what the steward actually produced, above everything else.
 *
 * This is a pure projection — it reads no new writers and writes nothing (C-M4-13). The numbers it
 * shows are counted from what the ledger recorded, never from a worker's own account, which is the
 * whole reason the section exists: 「改了什么」 must be provable.
 *
 * Ordering is fixed by the design's table: outcomes first (accepted, then awaiting-review, then the
 * greyed abandoned rows), then a separate 「进行中」 section. A row whose state the projection cannot
 * recognise is left out rather than shown in the wrong section — a wrong row is worse than a missing
 * one, because it would credit work that is not there.
 */
import type React from 'react'
import { translate } from '@/i18n/i18n'
import {
  splitOutcomeGroups,
  type OutcomeRow,
  type OutcomeState
} from '../../../../shared/steward-outcome-projection'

const STATE_ORDER: readonly OutcomeState[] = [
  'accepted',
  'awaiting-review',
  'abandoned',
  'running',
  'retrying'
]

export type StewardOutcomesProps = {
  rows: readonly OutcomeRow[]
  /** How a project id is shown; the caller owns display names (they depend on the worktree path). */
  projectName: (projectId: string) => string
}

function stateLabel(state: OutcomeState): string {
  switch (state) {
    case 'accepted':
      return translate('auto.components.steward.outcomes.accepted', '已验收')
    case 'awaiting-review':
      return translate('auto.components.steward.outcomes.awaitingReview', '等你过目')
    case 'running':
      return translate('auto.components.steward.outcomes.running', '进行中')
    case 'retrying':
      return translate('auto.components.steward.outcomes.retrying', '重试中')
    case 'abandoned':
      return translate('auto.components.steward.outcomes.abandoned', '已放弃')
  }
}

/** The one-line evidence summary: every number is a recorded fact, never prose. */
function evidenceLine(row: OutcomeRow): string {
  const parts: string[] = []
  parts.push(
    translate(
      'auto.components.steward.outcomes.files',
      '{{count}} 个文件 +{{added}}/−{{removed}}',
      {
        count: row.evidence.filesChanged,
        added: row.evidence.insertions,
        removed: row.evidence.deletions
      }
    )
  )
  parts.push(
    translate('auto.components.steward.outcomes.commands', '{{count}} 条验收命令', {
      count: row.evidence.commands
    })
  )
  if (row.branch !== null) {
    parts.push(row.branch)
  }
  if (row.prUrl !== null) {
    parts.push(row.prUrl)
  }
  return parts.join(' · ')
}

function retryLabel(row: OutcomeRow): string | null {
  return row.state === 'retrying'
    ? translate('auto.components.steward.outcomes.attempt', '第 {{count}} 次', {
        count: row.attempt
      })
    : null
}

function groupByProject(rows: readonly OutcomeRow[]): Map<string, OutcomeRow[]> {
  const byProject = new Map<string, OutcomeRow[]>()
  for (const row of rows) {
    const rows = byProject.get(row.projectId) ?? []
    rows.push(row)
    byProject.set(row.projectId, rows)
  }
  return byProject
}

function sortRows(rows: readonly OutcomeRow[]): OutcomeRow[] {
  return [...rows].sort((left, right) => {
    const byState = STATE_ORDER.indexOf(left.state) - STATE_ORDER.indexOf(right.state)
    return byState !== 0 ? byState : left.title.localeCompare(right.title)
  })
}

function Row({ row }: { row: OutcomeRow }): React.JSX.Element {
  const retry = retryLabel(row)
  return (
    <li
      className="flex flex-wrap items-baseline gap-x-2 rounded-md bg-muted/40 px-3 py-1.5 text-xs"
      data-state={row.state}
    >
      <span className="font-medium text-foreground">{stateLabel(row.state)}</span>
      <span className="truncate text-foreground">{row.title}</span>
      {retry !== null ? <span className="text-muted-foreground">{retry}</span> : null}
      <span className="text-muted-foreground">{evidenceLine(row)}</span>
    </li>
  )
}

export function StewardOutcomes({
  rows,
  projectName
}: StewardOutcomesProps): React.JSX.Element | null {
  if (rows.length === 0) {
    return null
  }
  const { outcomes, inProgress } = splitOutcomeGroups(rows)
  return (
    <section
      className="space-y-3"
      aria-label={translate('auto.components.steward.outcomes.title', '成果')}
    >
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {translate('auto.components.steward.outcomes.acceptedHeading', '成果')}
      </h3>
      {[...groupByProject(sortRows(outcomes))].map(([projectId, projectRows]) => (
        <div key={projectId} className="space-y-1.5">
          <h4 className="text-xs font-medium text-foreground">{projectName(projectId)}</h4>
          <ul className="space-y-1">
            {projectRows.map((row) => (
              <Row key={row.taskId} row={row} />
            ))}
          </ul>
        </div>
      ))}
      {inProgress.length > 0 ? (
        <>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {translate('auto.components.steward.outcomes.inProgressHeading', '进行中')}
          </h3>
          {[...groupByProject(sortRows(inProgress))].map(([projectId, projectRows]) => (
            <div key={projectId} className="space-y-1.5">
              <h4 className="text-xs font-medium text-foreground">{projectName(projectId)}</h4>
              <ul className="space-y-1">
                {projectRows.map((row) => (
                  <Row key={row.taskId} row={row} />
                ))}
              </ul>
            </div>
          ))}
        </>
      ) : null}
    </section>
  )
}

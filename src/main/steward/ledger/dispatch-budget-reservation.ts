import type SyncDatabase from '../../sqlite/sync-database'

/**
 * The budget half of one dispatch (M4 §9), kept out of `store-router-dispatch.ts` so that file stays
 * about runs and decisions. It is called **inside** `beginAttemptRun`'s transaction: reading what
 * the day already holds and inserting the claim must not be separable, or two dispatches racing for
 * the last of a day both see the same leftover.
 */

/** The caps one attempt is checked against, and what the caller expects it to cost. */
export type ReserveBudgetInput = {
  dayKey: string
  estimatedUsd: number
  projectUsdCap: number | null
  globalUsdCap: number | null
}

/**
 * Thrown inside the transaction when the day's budget has no room. Thrown rather than returned so
 * every existing `beginAttemptRun` caller keeps its `{ runId }` answer untouched; the callers that
 * pass a budget are the dispatch path, and that path is the only one expecting it. Throwing from
 * the transaction body rolls back the run `beginAttemptRun` already wrote, so a refused attempt
 * leaves neither a run nor a reservation behind.
 */
export class BudgetRefusedError extends Error {
  constructor(
    readonly scope: 'project' | 'global',
    readonly spentUsd: number,
    readonly capUsd: number
  ) {
    super(`today's ${scope} budget is spent ($${spentUsd.toFixed(2)} of $${capUsd.toFixed(2)})`)
    this.name = 'BudgetRefusedError'
  }
}

/**
 * Read the day's totals, compare against both caps (global first), and insert the claim. Every
 * dispatch spends global, so the global total counts every row of the day and the project total
 * counts the rows of one project.
 */
export function reserveBudgetInTransaction(
  db: SyncDatabase,
  input: { runId: string; projectId: string; at: number; budget: ReserveBudgetInput }
): void {
  const { budget } = input
  const global = spentOf(db, budget.dayKey)
  if (budget.globalUsdCap !== null && global + budget.estimatedUsd > budget.globalUsdCap) {
    throw new BudgetRefusedError('global', global, budget.globalUsdCap)
  }
  const project = spentOf(db, budget.dayKey, input.projectId)
  if (budget.projectUsdCap !== null && project + budget.estimatedUsd > budget.projectUsdCap) {
    throw new BudgetRefusedError('project', project, budget.projectUsdCap)
  }
  db.prepare(
    `INSERT INTO steward_budget_reservations
       (projectId, runId, scope, dayKey, estimatedUsd, at, heartbeatAt, settledAt)
       VALUES (?, ?, 'global', ?, ?, ?, ?, NULL)`
  ).run(input.projectId, input.runId, budget.dayKey, budget.estimatedUsd, input.at, input.at)
}

function spentOf(db: SyncDatabase, dayKey: string, projectId?: string): number {
  const row =
    projectId === undefined
      ? db
          .prepare(
            'SELECT COALESCE(SUM(estimatedUsd), 0) AS total FROM steward_budget_reservations WHERE dayKey = ?'
          )
          .get(dayKey)
      : db
          .prepare(
            'SELECT COALESCE(SUM(estimatedUsd), 0) AS total FROM steward_budget_reservations WHERE dayKey = ? AND projectId = ?'
          )
          .get(dayKey, projectId)
  return Number(row?.total ?? 0)
}

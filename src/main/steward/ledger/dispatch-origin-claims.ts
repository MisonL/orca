import type SyncDatabase from '../../sqlite/sync-database'

/**
 * The origin claim behind one external object (M4 §5.1, codex B3): "one task per object, and the
 * ledger decides which one".
 *
 * A snapshot read of the claims table tells the router whether an event is worth judging at all; that
 * read is *not* what stops two dispatches. The stop is the claim itself: an `INSERT … ON CONFLICT DO
 * NOTHING` in the same `BEGIN IMMEDIATE` as the run, so of two processes that both saw "no task is
 * working on this", exactly one writes the run and the other learns it lost. The functions live here
 * rather than on the store class because they must run **inside** the caller's transaction — the
 * ledger refuses nested transactions by design.
 */

/**
 * Thrown inside the dispatch transaction when another task already claimed the object. Thrown so the
 * run `beginAttemptRun` was about to write rolls back with it: a refused claim must leave neither a
 * run nor a claim, exactly like a refused budget.
 */
export class OriginClaimTakenError extends Error {
  constructor(
    readonly projectId: string,
    readonly originKey: string,
    /** The decision that holds the claim: its run is the task the event merged into. */
    readonly holderDecisionId: number
  ) {
    super(
      `steward origin ${originKey} of project ${projectId} is claimed by decision ${String(holderDecisionId)}`
    )
    this.name = 'OriginClaimTakenError'
  }
}

/**
 * Claim one object for the dispatch happening in the caller's transaction, or refuse the claim.
 *
 * The plain case is the CAS the design names: no row, one insert, and a second dispatcher learns
 * `changes === 0`. The case the design's release rules make necessary (NSF-4) is a **re-claim by the
 * same task**: a retry replaces a run the task already owns, so the claim row exists and names that
 * earlier dispatch. Refusing would make every retry of an external task a merge into itself, so the
 * row is handed over to the new decision — but only when the existing claim's run belongs to
 * `taskId`. A claim held by *another* task refuses, which is the negative acceptance: an old card's
 * `retry-once` must not revive a task while a different one works the same object.
 */
export function claimOriginInTransaction(
  db: SyncDatabase,
  input: { projectId: string; originKey: string; decisionId: number; taskId: string; at: number }
): void {
  const { changes } = db
    .prepare(
      `INSERT INTO steward_origin_claims (projectId, originKey, decisionId, at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (projectId, originKey) DO NOTHING`
    )
    .run(input.projectId, input.originKey, input.decisionId, input.at)
  if (Number(changes) === 1) {
    return
  }
  const row = db
    .prepare('SELECT decisionId FROM steward_origin_claims WHERE projectId = ? AND originKey = ?')
    .get(input.projectId, input.originKey)
  // A conflict with no row to read is a torn ledger, and continuing would dispatch beside a claim
  // nothing can see.
  const holder = row === undefined ? null : Number(row.decisionId)
  if (holder === null) {
    throw new Error(`steward ledger holds no claim ${input.originKey} after a conflict`)
  }
  // The same decision dispatching again is a replayed write, not a second task (a retry under the
  // decision that settled the old report is exactly this).
  if (holder === input.decisionId) {
    return
  }
  if (taskOfDecision(db, holder) === input.taskId) {
    const { changes: moved } = db
      .prepare(
        `UPDATE steward_origin_claims SET decisionId = ?, at = ?
          WHERE projectId = ? AND originKey = ? AND decisionId = ?`
      )
      .run(input.decisionId, input.at, input.projectId, input.originKey, holder)
    if (Number(moved) !== 1) {
      throw new OriginClaimTakenError(input.projectId, input.originKey, holder)
    }
    return
  }
  throw new OriginClaimTakenError(input.projectId, input.originKey, holder)
}

/** The task the decision's run belongs to, or null when that decision produced no run. */
function taskOfDecision(db: SyncDatabase, decisionId: number): string | null {
  const row = db
    .prepare(
      `SELECT r.taskId
         FROM steward_events e
         JOIN steward_runs r ON r.id = e.runId
        WHERE e.kind = 'started'
          -- Lazy on purpose: a broken payload must read as "not this decision", not as an error.
          AND CASE
                WHEN json_valid(e.payload)
                THEN json_extract(e.payload, '$.decisionId')
              END = ?
        ORDER BY r.startedAt ASC, r.id ASC
        LIMIT 1`
    )
    .get(decisionId)
  return row === undefined ? null : String(row.taskId)
}

/**
 * Release the claim a run holds, when its outcome ends the object's work.
 *
 * §5.1 fixes which endings release and which keep: `accepted`, `failed` and `not-verified` release
 * (the work is over, so the object's next event may start its own task); `needs-human` keeps it (the
 * task is not over — a person still owes an answer, and a new event merging into it is the right
 * outcome); `evidence-passed` keeps it too (a passing verification awaiting its acceptance is not an
 * ending). `rejected` keeps it here for the same reason `evidence-passed` does: in this ledger every
 * `rejected` has a replacement attempt (or a queue position for one) in the same conclusion, so the
 * object's work has not ended — releasing there would open the object to a second task while the
 * retry is still the one that owns it.
 *
 * The claim is found through the decision that wrote it: the run's `started` event names it.
 */
export function releaseOriginClaimsOfRun(db: SyncDatabase, runId: string): void {
  db.prepare(
    `DELETE FROM steward_origin_claims
      WHERE decisionId = (
        SELECT CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.decisionId') END
          FROM steward_events e
         WHERE e.runId = ? AND e.kind = 'started'
         LIMIT 1)`
  ).run(runId)
}

/**
 * Reclaim claims left behind by a process that died (§5.1「崩溃后孤儿占位」): a claim older than the
 * cutoff whose decision is gone or settled, and whose run is not in flight, not waiting for a person,
 * and not waiting for a person to accept its output.
 *
 * §5.1 states the condition as「`at` 早于 X 且对应 decision 不存在或已终结」. Each exclusion is one
 * way the object is still owned:
 *  - a run still in flight (`launching`/`running`/`recovering`) — a long task is not an orphan;
 *  - a `needs-human` run — a person has a card open on it and the claim must keep the object;
 *  - an `evidence-passed` outcome — the output is waiting for a person's acceptance, which §5.1
 *    keeps the claim for;
 *  - a `pending` decision — the judgement is still owed (boot's reconciliation settles it), and
 *    freeing the object first would let a second task start on work that is about to be judged.
 *
 * What is left is a real leak: a dispatch that claimed the object and then failed before anything
 * concluded it (a spawn that never became a run, a crash between the run's end and its settlement),
 * whose decision is nevertheless settled. There is nobody left to release it.
 */
export function reclaimOrphanOriginClaims(db: SyncDatabase, cutoff: number): number {
  const { changes } = db
    .prepare(
      `DELETE FROM steward_origin_claims
        WHERE at < ?
          AND NOT EXISTS (
            SELECT 1
              FROM steward_events e
              JOIN steward_runs r ON r.id = e.runId
              LEFT JOIN steward_run_outcomes o ON o.runId = r.id
             WHERE e.kind = 'started'
               AND CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.decisionId') END
                   = steward_origin_claims.decisionId
               AND (r.state IN ('launching', 'running', 'recovering', 'needs-human')
                    OR o.outcome = 'evidence-passed'))
          AND NOT EXISTS (
            SELECT 1 FROM steward_decisions d
             WHERE d.id = steward_origin_claims.decisionId AND d.stage = 'pending')`
    )
    .run(cutoff)
  return Number(changes)
}

/**
 * The v9 control-plane reads and origin claims (M4 design §5.1 / §8.2, C-M4-15 / C-M4-23).
 *
 * These tables only exist at v9, which is why they live in their own file: an older ledger is opened
 * in transition mode and never handed a store (see `ledger-transition.ts`). The methods are narrow,
 * because the snapshot needs two booleans — not another projection of the whole ledger.
 */
import { nextUpdatedAt } from './ledger-cursor'
import { SerializedLedgerWriter } from './serialized-writer'
import type { StewardBudgetBasis } from '../../../shared/steward-run-list-view-types'

/** The control-state row §9's basis lives in; one key, so a re-read can never disagree with a write. */
const BUDGET_BASIS_KEY = 'budget-basis'

/** The control-state row Q-M5-9's cost marker lives in: the last run that could not be priced. */
const COST_UNAVAILABLE_KEY = 'cost-unavailable'

/** Why an ended run left no `steward_run_costs` row, and which run that was. */
export type StewardCostUnavailable = { reason: string; runId: string; at: number }

/** A stored JSON object is the only shape a marker can come back in; anything else is no marker. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The one fold from a stored value to the marker. A row this build cannot read is no marker at all:
 * a cost failure is a fact a person acts on, and quoting a half-parsed one would invent a reason.
 */
function costUnavailableOfValue(value: unknown): StewardCostUnavailable | null {
  if (typeof value !== 'string') {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!isJsonObject(parsed)) {
    return null
  }
  const { reason, runId, at } = parsed
  if (typeof reason !== 'string' || reason === '' || typeof runId !== 'string') {
    return null
  }
  if (typeof at !== 'number' || !Number.isFinite(at)) {
    return null
  }
  return { reason, runId, at }
}

/**
 * The one fold from a stored value to §9's basis. The ledger's reader and the remote projection
 * both call it, so a viewer can never quote a value the judging host's own read would refuse.
 */
export function budgetBasisOfValue(value: unknown): StewardBudgetBasis | null {
  return value === 'session' || value === 'tokens' || value === 'run-count' ? value : null
}

export abstract class SerializedControlStateReader extends SerializedLedgerWriter {
  /**
   * How the host that judges today counts the budget (M4 §9): `session` when it prices runs from
   * the transcript scanner, `run-count` when it cannot. Null means no judging host has recorded
   * one — a viewer must not turn that absence into a claim.
   */
  budgetBasis(): StewardBudgetBasis | null {
    const row = this.db
      .prepare("SELECT value FROM steward_control_state WHERE key = 'budget-basis'")
      .get()
    return budgetBasisOfValue(row === undefined ? null : row.value)
  }

  /** Whether a global pause is in effect for the day `midnight` starts. */
  isGloballyPaused(midnight: number): boolean {
    const row = this.db
      .prepare("SELECT value FROM steward_control_state WHERE key = 'global-paused-until'")
      .get()
    return row !== undefined && Number(row.value) > midnight
  }

  /**
   * Q-M5-9: the last ended run that left no `steward_run_costs` row because pricing said no, and
   * the gate that said it. Null when nothing has failed to price since this marker existed — an
   * absent marker claims nothing, like an absent basis.
   */
  costUnavailable(): StewardCostUnavailable | null {
    const row = this.db
      .prepare('SELECT value FROM steward_control_state WHERE key = ?')
      .get(COST_UNAVAILABLE_KEY)
    return costUnavailableOfValue(row === undefined ? null : row.value)
  }

  /** When a global pause ends, or null when none is set: the queue's retry time after a pause. */
  globalPauseUntil(): number | null {
    const row = this.db
      .prepare("SELECT value FROM steward_control_state WHERE key = 'global-paused-until'")
      .get()
    const until = row === undefined ? null : Number(row.value)
    return until !== null && Number.isFinite(until) ? until : null
  }

  /** Whether the project's own pause has not yet expired. */
  isProjectAutoPaused(projectId: string, now: number): boolean {
    const row = this.db
      .prepare('SELECT autoPausedUntil FROM steward_projects WHERE id = ?')
      .get(projectId)
    const until = row === undefined ? null : Number(row.autoPausedUntil)
    return until !== null && Number.isFinite(until) && until > now
  }

  /**
   * Whether another task already owns this external object. The origin-claims table's primary key
   * makes the *write* the atomic claim; this is only what the rule reads before deciding.
   */
  hasOriginClaim(projectId: string, originKey: string): boolean {
    return (
      this.db
        .prepare(
          'SELECT decisionId FROM steward_origin_claims WHERE projectId = ? AND originKey = ?'
        )
        .get(projectId, originKey) !== undefined
    )
  }

  /**
   * The task that holds the object's claim, read through the claim's decision — the task an event
   * merged into (§5.1). Null when nobody holds it (or the holder produced no run).
   */
  originClaimHolder(projectId: string, originKey: string): string | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT r.taskId
           FROM steward_origin_claims c
           JOIN steward_events e
             ON e.kind = 'started'
            AND CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.decisionId') END
                = c.decisionId
           JOIN steward_runs r ON r.id = e.runId
          WHERE c.projectId = ? AND c.originKey = ?
          ORDER BY r.startedAt DESC, r.id DESC
          LIMIT 1`
      )
      .get(projectId, originKey)
    return row === undefined ? null : String(row.taskId)
  }
}

/**
 * The writes behind `steward.control` (M4 §8.2, C-M4-23). They live on the same class that reads
 * these facts, so the snapshot's pause answer and the person's pause write can never disagree about
 * a key name or a column. `null` clears: a resume is the absence of the row/column, not a past time.
 */
export abstract class SerializedControlStateWriter extends SerializedControlStateReader {
  /**
   * Record how this host counts the budget (M4 §9). Written when the router starts judging, not on
   * a judgement: the basis is a property of the host's wiring, and a reader must be able to tell
   * "runs are counted, not dollars" before the first run has ended. A takeover overwrites it — the
   * fact belongs to whoever judges now.
   */
  setBudgetBasis(basis: StewardBudgetBasis, now: number = Date.now()): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare(
          `INSERT INTO steward_control_state (key, value, at) VALUES (?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, at = excluded.at`
        )
        .run(BUDGET_BASIS_KEY, basis, now)
    })
  }

  /**
   * Q-M5-9: record that this run ended without a bill and which gate refused to price it. The latest
   * occurrence replaces the last — the marker answers "why was the last unpriced run unpriced",
   * not a history (the history is every run with no cost row).
   */
  noteCostUnavailable(entry: { reason: string; runId: string }, now: number = Date.now()): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare(
          `INSERT INTO steward_control_state (key, value, at) VALUES (?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, at = excluded.at`
        )
        .run(
          COST_UNAVAILABLE_KEY,
          JSON.stringify({ reason: entry.reason, runId: entry.runId, at: now }),
          now
        )
    })
  }

  /** The global pause: one control-state row, written by the lease holder on a person's command. */
  setGlobalPauseUntil(until: number | null, now: number): void {
    this.runSerializedWrite(() => {
      if (until === null) {
        this.db.prepare("DELETE FROM steward_control_state WHERE key = 'global-paused-until'").run()
        return
      }
      this.db
        .prepare(
          `INSERT INTO steward_control_state (key, value, at) VALUES ('global-paused-until', ?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, at = excluded.at`
        )
        .run(String(until), now)
    })
  }

  /**
   * §8.2's audit for a global control: who (the paired device, or the caller kind), what, and why,
   * in its own row. Written after the state change on purpose — an audit row that could roll the
   * pause back would trade the person's intent for bookkeeping — and persisted, because a console
   * line dies with the process and the next maintainer cannot ask it who paused the fleet.
   */
  appendControlAudit(entry: { what: string; why: string; who: string }, now: number): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare('INSERT INTO steward_control_audit (what, why, who, at) VALUES (?, ?, ?, ?)')
        .run(entry.what, entry.why, entry.who, now)
    })
  }

  /** A project's pause: the two columns the project row already has for exactly this. */
  setProjectAutoPauseUntil(projectId: string, until: number | null, reason: string | null): void {
    this.runSerializedWrite(() => {
      this.db
        .prepare(
          'UPDATE steward_projects SET autoPausedUntil = ?, autoPausedReason = ?, updatedAt = ? WHERE id = ?'
        )
        .run(until, reason, nextUpdatedAt(this.db), projectId)
    })
  }
}

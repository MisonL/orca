/**
 * The ledger's transition mode (M4 design §6.3, C-M4-19): the window between "a newer binary is
 * running" and "the file has been upgraded to v9".
 *
 * Why the window has to exist: `orca steward verify` opens the ledger **twice** — once before its
 * command, once after it to record the evidence (`steward-verify.ts`). The second open can land
 * minutes after the first, in a process that started before the upgrade and therefore cannot be
 * patched. Upgrading the file underneath it strands that write: the command ran, the evidence was
 * never recorded. The only workable direction is the one taken here — **while an old writer may
 * still be alive, nobody migrates the file**.
 *
 * What each side may do while the file is older than v9:
 *   - the owner (orcad/desktop) opens it with `allowMigrate: false` and runs in transition mode: no
 *     router, no trigger table, no watchdog — all three name v9 objects that do not exist yet, so
 *     each one would fail with `no such table`. It only accepts inbound bookkeeping through
 *     `appendCommandEvidence` and mirrors observed run states into the v8 tables that do exist.
 *   - this module answers the two questions that mode needs: *what shape is the file* and *has it
 *     drained*. It hands out **no `LedgerStore` for an older file** — the store's queries name v9
 *     columns, and a store that half-works is worse than none.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedgerDatabase } from './open-ledger'
import { IN_FLIGHT_RUN_STATES_SQL } from './run-states'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { ledgerStoreOn, type LedgerStore } from './store'
import { STALLED_CLAIM_KEY_PREFIX } from '../stalled-claim-key'

/** The marker beside the ledger: present exactly between "migration started" and "migration done". */
const TRANSITION_MARKER_NAME = 'steward-ledger.migrating'

/** Where the marker for a given ledger file lives — the same directory, never inside the database. */
export function transitionMarkerPath(ledgerPath: string): string {
  return join(dirname(ledgerPath), TRANSITION_MARKER_NAME)
}

/**
 * What the transition mode concluded. `transitioning` carries the drain verdict so a caller can say
 * "升级中：等当前任务跑完" instead of silently not dispatching (§6.3, C-M4-19's honest wording).
 */
export type TransitionState =
  | { kind: 'steady' }
  | { kind: 'transitioning'; drained: boolean; reason: string }

export type TransitioningLedger =
  /** The file is at this build's schema: the caller gets a normal store and no transition. */
  | { state: { kind: 'steady' }; store: LedgerStore }
  /**
   * The file is older than this build. No store: nothing here can run against it (see the module
   * doc). `version` is what the file is stamped with, so the caller can name it in a card/log.
   */
  | { state: { kind: 'transitioning'; drained: boolean; reason: string }; version: number }

/**
 * Open the ledger for the owner, upgrading it only when that is safe to do *now*.
 *
 * A missing or empty file is created at v9: there is no old writer to strand. An older file opens
 * as-is and reports `transitioning`; the migration itself is a separate, explicit step
 * (`orca steward migrate`, §6.3) so that it can wait for the drain point.
 */
export function openLedgerTransitioning(ledgerPath: string): TransitioningLedger {
  const db = openLedgerDatabase(ledgerPath, { allowMigrate: false })
  let version: number
  try {
    version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  } catch (error) {
    db.close()
    throw error
  }
  if (version === LEDGER_SCHEMA_VERSION) {
    return { state: { kind: 'steady' }, store: ledgerStoreOn(db) }
  }
  // Older than this build: close the connection rather than leave a half-usable handle open. The
  // narrow evidence writer opens its own connection per call (Task 5), deliberately.
  db.close()
  const report = readDrainReport(ledgerPath)
  return {
    state: {
      kind: 'transitioning',
      drained: report.drained,
      reason: report.reason
    },
    version
  }
}

/**
 * Whether the ledger has drained — three conditions, each reachable (§6.3 C-M4-19.4):
 *
 * 1. no run is in flight (`launching`/`running`/`recovering`). This is what "a task will finish
 *    rather than be interrupted" means, stated as a row count.
 * 2. no pending decision is going to be **written** to. A pending decision with no card waits on a
 *    judgement that is still running somewhere, so the file is still being written. One that already
 *    owns a `stalled-claim` card is waiting on a **person**, and `reconcile-unjudged` never replays
 *    or settles it — so it would never disappear, and blocking on it would mean the upgrade never
 *    happens. Those are carried across the migration untouched and keep their cards.
 *
 * A v7-and-older ledger has no `steward_decisions` table at all; the claim mechanism arrived with
 * v8, so an absent table means "no pending claim", never "unreadable".
 */
export type DrainReport = { drained: boolean; reason: string }

export function readDrainReport(ledgerPath: string): DrainReport {
  const db = new SyncDatabase(ledgerPath)
  try {
    return drainReportOf(db)
  } finally {
    db.close()
  }
}

/**
 * The same three conditions, judged **inside the caller's write transaction**. This is the form the
 * migration uses: a drain check outside the lock that protects the migration is a check another
 * writer can invalidate between the look and the write (a new run starts, and the file is migrated
 * under it — the exact stranding the whole window exists to prevent).
 */
export function inTransactionDrainReport(db: SyncDatabase): DrainReport {
  return drainReportOf(db)
}

function drainReportOf(db: SyncDatabase): DrainReport {
  const inFlight = db
    .prepare(`SELECT id FROM steward_runs WHERE state IN ${IN_FLIGHT_RUN_STATES_SQL} ORDER BY id`)
    .all()
    .map((row) => String(row.id))
  if (inFlight.length > 0) {
    return {
      drained: false,
      reason: `${String(inFlight.length)} run(s) still in flight: ${inFlight.join(', ')}`
    }
  }
  if (!tableExists(db, 'steward_decisions')) {
    return { drained: true, reason: 'no claims table to wait on' }
  }
  const pending = db
    .prepare(
      `SELECT d.id AS id FROM steward_decisions d
        WHERE d.stage = 'pending'
          AND NOT EXISTS (
            SELECT 1 FROM steward_project_events e
             WHERE e.dedupeKey = ? || CAST(d.id AS TEXT)
          )
        ORDER BY d.id`
    )
    .all(STALLED_CLAIM_KEY_PREFIX)
    .map((row) => String(row.id))
  if (pending.length > 0) {
    return {
      drained: false,
      reason: `${String(pending.length)} unresolved claim(s): ${pending.join(', ')}`
    }
  }
  return { drained: true, reason: 'nothing in flight and nothing waiting to be judged' }
}

function tableExists(db: SyncDatabase, table: string): boolean {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  )
}

/**
 * Raise the barrier before the migration transaction. An old `verify` starting its second open
 * mid-migration finds the marker and reports `evidence: missing` (Task 5) instead of writing into a
 * half-migrated file — the failure becomes visible without patching the old process.
 */
export function raiseTransitionMarker(ledgerPath: string, at: number): void {
  writeFileSync(
    transitionMarkerPath(ledgerPath),
    JSON.stringify({ startedAt: at, pid: process.pid }),
    // 0600: the marker sits beside a file that records every command.
    { mode: 0o600 }
  )
}

/** Lower the barrier. Safe when absent, and only ever called after a migration succeeded. */
export function clearTransitionMarker(ledgerPath: string): void {
  rmSync(transitionMarkerPath(ledgerPath), { force: true })
}

/** Whether a migration is in flight right now, per the marker. */
export function isMigrationInFlight(ledgerPath: string): boolean {
  return existsSync(transitionMarkerPath(ledgerPath))
}

/**
 * The marker's contents, or null when there is none. Unparsable contents still count as "in flight":
 * a marker nobody can read is a marker someone should look at, never one to ignore.
 */
export function readTransitionMarker(
  ledgerPath: string
): { startedAt: number; pid: number } | { malformed: true } | null {
  const path = transitionMarkerPath(ledgerPath)
  if (!existsSync(path)) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed === 'object' && parsed !== null) {
      const { startedAt, pid } = parsed as { startedAt?: unknown; pid?: unknown }
      if (typeof startedAt === 'number' && typeof pid === 'number') {
        return { startedAt, pid }
      }
    }
    return { malformed: true }
  } catch {
    return { malformed: true }
  }
}

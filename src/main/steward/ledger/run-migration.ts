/**
 * The one place the ledger is upgraded (M4 design §6.3, C-M4-19).
 *
 * Two orderings matter here, and both come from the same fact: an older `verify` process may open
 * this file after its command finishes, minutes after this code ran.
 *
 * 1. **The marker goes up before the lock is taken.** A verifier's second open checks it; raised
 *    afterwards, it would let a write in through the very window the migration occupies.
 * 2. **The drain point is judged inside the migration's own write transaction.** A drain check made
 *    outside the lock is a check another writer can invalidate before the upgrade — a run started in
 *    between would be migrated under. So the sequence is: `BEGIN IMMEDIATE`, re-read the stamp,
 *    judge the drain point, migrate, stamp the version, write `migration-done`, `COMMIT`.
 *    (The v9 steps create tables, which SQLite permits in a transaction; no `PRAGMA journal_mode`
 *    change happens here, so nothing forces an implicit commit.)
 *
 * What the marker must *not* do is outlive a finished migration: it is cleared only after the
 * transaction committed, and — because a crash can land between the commit and the clear — a run that
 * finds the file already at this version with a marker still present clears it, since the commit is
 * the proof that the migration happened.
 */
import SyncDatabase from '../../sqlite/sync-database'
import { defaultLedgerPath } from './store'
import { insertProjectEventRow } from './project-event-insert'
import {
  clearTransitionMarker,
  inTransactionDrainReport,
  raiseTransitionMarker,
  readTransitionMarker
} from './ledger-transition'
import { applyMigrationSteps } from './open-ledger'
import { LEDGER_SCHEMA_VERSION } from './schema'
import type { UpgradeSource } from './migration-steps'

export type MigrationOutcome =
  | { kind: 'steady'; version: number }
  | { kind: 'too-new'; version: number }
  | { kind: 'not-drained'; reason: string }
  | { kind: 'migrated'; from: number; to: number }

/**
 * Upgrade `ledgerPath` to this build's version if it is safe right now. Never throws for the states
 * it is meant to report (a newer file, a drain point that is not reached); a failure of the upgrade
 * itself propagates, with the file rolled back and the marker left up.
 */
export function runLedgerMigration(ledgerPath: string, now: number = Date.now()): MigrationOutcome {
  const version = readUserVersion(ledgerPath)
  if (version === LEDGER_SCHEMA_VERSION) {
    // A marker here is a crash between the commit and the clear: the stamp proves the migration
    // finished, so the marker is cleared rather than blocking every verifier from now on.
    if (readTransitionMarker(ledgerPath) !== null) {
      clearTransitionMarker(ledgerPath)
    }
    return { kind: 'steady', version }
  }
  if (version > LEDGER_SCHEMA_VERSION) {
    // A file from a newer build: this one cannot read it, and must not try to "upgrade" it.
    return { kind: 'too-new', version }
  }
  // A marker already present was left by a run that did not finish. Clearing it first makes this
  // attempt the one that owns the barrier — otherwise a not-drained or a failed outcome would leave
  // the stale marker up for ever, and every later verifier would report `evidence: missing`.
  clearTransitionMarker(ledgerPath)
  raiseTransitionMarker(ledgerPath, now)
  const db = new SyncDatabase(ledgerPath)
  try {
    db.pragma('busy_timeout = 5000')
    // Every writer on this file serializes behind this lock; the drain judgement inside it is the
    // one that holds.
    db.exec('BEGIN IMMEDIATE')
    let committed = false
    try {
      const stamp = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (stamp === LEDGER_SCHEMA_VERSION) {
        // Another process migrated while we waited for the lock. Nothing left to do, and its own
        // `migration-done` is already the record.
        db.exec('COMMIT')
        committed = true
        return { kind: 'steady', version: stamp }
      }
      const drain = inTransactionDrainReport(db)
      if (!drain.drained) {
        db.exec('ROLLBACK')
        committed = true
        clearTransitionMarker(ledgerPath)
        return { kind: 'not-drained', reason: drain.reason }
      }
      applyMigrationSteps(db, stamp as UpgradeSource)
      // Written through the bare statement, not a store's serialized write: this event must land in
      // the same transaction as the schema, and `runSerializedWrite` would open a nested BEGIN.
      insertProjectEventRow(db, {
        projectId: '',
        kind: 'note',
        dedupeKey: `migration-done:${String(stamp)}:${String(LEDGER_SCHEMA_VERSION)}`,
        payload: JSON.stringify({
          fromVersion: stamp,
          toVersion: LEDGER_SCHEMA_VERSION,
          at: now,
          // The timeline renders a note from `payload.text`; without it this row shows as raw JSON.
          text: `steward ledger migrated from v${String(stamp)} to v${String(LEDGER_SCHEMA_VERSION)}`
        }),
        at: now
      })
      db.exec('COMMIT')
      committed = true
    } finally {
      if (!committed && db.isTransaction) {
        db.exec('ROLLBACK')
      }
    }
    clearTransitionMarker(ledgerPath)
    return { kind: 'migrated', from: version, to: LEDGER_SCHEMA_VERSION }
  } finally {
    db.close()
  }
}

/** Whether `ledgerPath` needs upgrading right now, without opening a store (daemon boot). */
export function ledgerNeedsMigration(ledgerPath: string = defaultLedgerPath()): boolean {
  return readUserVersion(ledgerPath) < LEDGER_SCHEMA_VERSION
}

/**
 * The stamp, read without the ledger's own open path: `openLedgerDatabase` treats a *newer* stamp as
 * unreadable, which is right everywhere else and wrong here — "this build is older than the file" is
 * a state to report, not an error to throw over.
 */
function readUserVersion(ledgerPath: string): number {
  const db = new SyncDatabase(ledgerPath)
  try {
    return Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  } finally {
    db.close()
  }
}

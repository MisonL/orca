/**
 * The narrow write the `verify` CLI is allowed while the ledger is mid-upgrade (M4 design §6.3,
 * C-M4-19.1 / C-M4-19.5): one `command` event, by explicit column names, and nothing else.
 *
 * Why a dedicated API instead of "open the store": the process doing this can be an **older build**
 * that started before the upgrade. Whatever it writes must be legal against both v8 and v9, so the
 * statement below names only columns that have existed since v1 — it can never touch a v9 table or
 * column, and it does not depend on this build's `LEDGER_SCHEMA_VERSION` matching the file's.
 *
 * Why it checks the marker: an old verifier opens the ledger *after* its command finishes, which may
 * be long after the upgrade landed. If the migration is in progress, the honest report is "evidence
 * not recorded" — the caller then tells the worker `evidence: missing` instead of writing into a
 * half-migrated file. That failure is visible without patching the old process.
 */
import { existsSync } from 'node:fs'
import SyncDatabase from '../../sqlite/sync-database'
import { isMigrationInFlight } from './ledger-transition'

export type AppendCommandEvidenceResult =
  | { written: true }
  | {
      written: false
      reason: 'migration-in-progress' | 'no-such-run' | 'unreadable'
      detail?: string
    }

/** The event kind the worker's acceptance reads as command evidence, as recorded since M1. */
export const COMMAND_EVENT_KIND = 'command'

/**
 * Record one command event for `runId`. Returns a result rather than throwing: the command already
 * ran and its own exit code is the process's, so a failed evidence write must be reported *beside*
 * that exit code, never take its place (the design's `evidence: written|missing` line).
 */
export function appendCommandEvidence(
  ledgerPath: string,
  runId: string,
  payload: string,
  now: number = Date.now()
): AppendCommandEvidenceResult {
  if (!existsSync(ledgerPath)) {
    return { written: false, reason: 'no-such-run', detail: 'ledger does not exist' }
  }
  if (isMigrationInFlight(ledgerPath)) {
    return { written: false, reason: 'migration-in-progress' }
  }
  let db: SyncDatabase
  try {
    db = new SyncDatabase(ledgerPath)
    // A migration in another process holds the write lock; waiting a moment is right, and failing
    // after that is still reported as "no evidence" rather than as a lost run.
    db.pragma('busy_timeout = 2000')
  } catch (error) {
    return { written: false, reason: 'unreadable', detail: describe(error) }
  }
  try {
    // A ledger that belongs to nobody else, or an in-memory one, has no run table yet.
    const run = db.prepare('SELECT id FROM steward_runs WHERE id = ?').get(runId)
    if (run === undefined) {
      return { written: false, reason: 'no-such-run' }
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO steward_events (runId, kind, payload, at) VALUES (?, ?, ?, ?)').run(
        runId,
        COMMAND_EVENT_KIND,
        payload,
        now
      )
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
      throw error
    }
    return { written: true }
  } catch (error) {
    return { written: false, reason: 'unreadable', detail: describe(error) }
  } finally {
    db.close()
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

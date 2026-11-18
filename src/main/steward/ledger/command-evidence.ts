/**
 * The narrow write the `verify` CLI is allowed while the ledger is mid-upgrade (M4 design §6.3,
 * C-M4-19.1 / C-M4-19.5): one `command` event, by explicit column names, and nothing else.
 *
 * Why a dedicated API instead of "open the store": the process doing this can be an **older build**
 * that started before the upgrade. Whatever it writes must be legal against both v8 and v9, so the
 * statement below names only columns that have existed since v1 — it can never touch a v9 table or
 * column, and it does not depend on this build's `LEDGER_SCHEMA_VERSION` matching the file's.
 *
 * Why it checks both marker spellings: an old verifier opens the ledger *after* its command finishes,
 * which may be long after the upgrade landed, and the owner that raised the marker may be a newer
 * build than this one. If the migration is in progress, the honest report is "evidence
 * not recorded" — the caller then tells the worker `evidence: missing` instead of writing into a
 * half-migrated file. That failure is visible without patching the old process.
 */
import { existsSync } from 'node:fs'
import SyncDatabase from '../../sqlite/sync-database'
import { isMigrationInFlight } from './ledger-transition'
import { LEDGER_SCHEMA_VERSION } from './schema'

/**
 * Whether this write leaves the run's cost accountable. A `command` event is what the run's cost is
 * read from (Task 9), and that read joins `steward_run_costs` — a table only a v9 file has. A v8
 * file accepts the evidence (it is legal v1 SQL) but cannot count it, and the caller has to say so
 * rather than let a worker believe it counts.
 */
export type AppendCommandEvidenceResult =
  | { written: true; runCost: 'counted' | 'not-counted' }
  | {
      written: false
      reason: 'migration-in-progress' | 'schema-too-new' | 'no-such-run' | 'unreadable'
      detail?: string
    }

/**
 * What the caller knows about the command, when it has not serialized the payload itself. The payload
 * this produces is the shape every reader already parses (`steward-verify.ts` writes it verbatim), so
 * a caller can hand the facts and nobody has to keep two spellings of the same JSON in step.
 */
export type CommandEvidenceInput = { command: string; exitCode: number }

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
  payload: string | CommandEvidenceInput,
  now: number = Date.now()
): AppendCommandEvidenceResult {
  if (!existsSync(ledgerPath)) {
    return { written: false, reason: 'no-such-run', detail: 'ledger does not exist' }
  }
  // The marker where an owner raises it — beside the ledger, not inside it (§6.3). This build keeps
  // the marker in the ledger's own directory (`ledger-transition.ts`); an owner upgrading toward a
  // newer schema may keep it beside the file (`<ledger>.migration-in-progress`), and ignoring that
  // spelling would write into the half-migrated file this check exists to keep out.
  if (isMigrationInFlight(ledgerPath) || existsSync(`${ledgerPath}.migration-in-progress`)) {
    return { written: false, reason: 'migration-in-progress' }
  }
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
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
    // A file stamped newer than this build is one whose owner this process is not: a migration it
    // cannot run already happened, and a v1-shaped row would be invisible (or wrong) to that owner.
    if (ledgerVersionOf(db) > LEDGER_SCHEMA_VERSION) {
      return { written: false, reason: 'schema-too-new' }
    }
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
        serialized,
        now
      )
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
      throw error
    }
    return { written: true, runCost: costTableExists(db) ? 'counted' : 'not-counted' }
  } catch (error) {
    return { written: false, reason: 'unreadable', detail: describe(error) }
  } finally {
    db.close()
  }
}

/** Whether this file has the v9 cost table the run's cost is read through. */
function costTableExists(db: SyncDatabase): boolean {
  try {
    db.prepare('SELECT runId FROM steward_run_costs LIMIT 0')
    return true
  } catch {
    return false
  }
}

/** The file's stamped schema version; 0 for a file no ledger has opened yet. */
function ledgerVersionOf(db: SyncDatabase): number {
  const row = db.prepare('PRAGMA user_version').get()
  return Number(row === undefined ? 0 : (row.user_version ?? 0))
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

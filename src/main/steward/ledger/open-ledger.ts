import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { hardenSqliteDatabaseFiles } from '../../sqlite/harden-database-files'
import { isSqliteCorruption } from '../../sqlite/sqlite-read-failure'
import SyncDatabase from '../../sqlite/sync-database'
import { STEWARD_LEDGER_UNREADABLE } from './errors'
import { columnDefinitionSql } from './migrate-v7-to-v8'
import { MIGRATION_STEPS, type UpgradeSource } from './migration-steps'
import {
  CREATE_LEDGER_SQL,
  LEDGER_SCHEMA_VERSION,
  introducedIn,
  LEDGER_TABLE_COLUMNS,
  LEDGER_TABLES,
  type LedgerColumn
} from './schema'

/** What the probe found; `migrate` carries the version the ledger was stamped with. */
type LedgerInspection = { kind: 'create' | 'ready' } | { kind: 'migrate'; from: UpgradeSource }

export type OpenLedgerOptions = {
  /**
   * Whether an older ledger may be upgraded in place. True by default — the owner always wants the
   * file at its own version. The transition mode (M4 design §6.3, C-M4-19) passes `false`: until the
   * drain point, a `verify` started before the upgrade may still open this file, and upgrading under
   * it is exactly what would strand that process. With `false` an older ledger opens as-is and the
   * caller must decide what it can read; only `appendCommandEvidence` may write through it.
   */
  allowMigrate?: boolean
}

/**
 * Open (and if needed create or migrate) the ledger file. Returns the open connection; the caller
 * owns it. Any failure leaves the file exactly as it was: the ledger is never rebuilt or truncated.
 */
export function openLedgerDatabase(dbPath: string, options: OpenLedgerOptions = {}): SyncDatabase {
  const allowMigrate = options.allowMigrate ?? true
  const inMemory = dbPath === ':memory:'
  if (!inMemory) {
    // SQLite will not create the parent directory itself. 0700: the ledger records every command.
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  }

  let db: SyncDatabase
  try {
    db = new SyncDatabase(dbPath)
  } catch (error) {
    // Corruption keeps the ledger contract. A directory, CANTOPEN or a permission failure is not
    // corruption: keep the driver error as the cause and name the path so it stays diagnosable.
    if (isSqliteCorruption(error)) {
      throw new Error(STEWARD_LEDGER_UNREADABLE, { cause: error })
    }
    throw new Error(`steward ledger cannot be opened at ${dbPath}: ${describeError(error)}`, {
      cause: error
    })
  }

  try {
    configurePragmas(db)
    const inspection = inspectLedger(db)
    if (inspection.kind === 'migrate' && allowMigrate) {
      // Migrate before switching to WAL so a failed migration leaves the file shape untouched.
      try {
        migrateLedgerSchema(db, inspection.from)
      } catch (error) {
        // Two processes can open the same old ledger at once; the loser's ALTERs then hit columns the
        // winner had already added. That is not a broken ledger — re-probe, and continue only when the
        // file really is at this build's version now. Anything else is reported exactly as it failed.
        if (!isAtCurrentSchema(db)) {
          throw error
        }
      }
      // The upgrade must produce a file that reads as this build's schema. A ledger stamped older
      // than its actual shape has no migration step left that adds the missing column; without this
      // probe it would open as "ready" and fail one query at a time, at run time.
      inspectLedger(db)
    }
    if (!inMemory) {
      // journal_mode rewrites the file header: only after the probe proved this is our ledger.
      switchToWal(db, dbPath)
    }
    if (inspection.kind === 'create') {
      createLedgerSchema(db)
    }
    if (!inMemory) {
      // Covers the database file and any -wal/-shm sidecars already present.
      hardenSqliteDatabaseFiles(dbPath)
    }
    return db
  } catch (error) {
    db.close()
    throw asUnreadable(error)
  }
}

/** Decide whether the file is new, an older ledger to upgrade in place, or this build's schema. */
function inspectLedger(db: SyncDatabase): LedgerInspection {
  let version: number
  let tableCount: number
  try {
    version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    tableCount = Number(
      db
        .prepare(
          "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        )
        .get()?.count ?? 0
    )
  } catch (error) {
    throw asUnreadable(error)
  }

  // A zero-byte or freshly created file: user_version 0 and no tables.
  if (version === 0 && tableCount === 0) {
    return { kind: 'create' }
  }
  // Any other stamp (foreign database, newer build) is reported instead of written over. The one
  // whitelist: every version with a path to the current shape, plus the current one itself.
  if (version !== LEDGER_SCHEMA_VERSION && !(version in MIGRATION_STEPS)) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }

  const present = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name))
  )
  // Some versions add a table, and an older ledger is upgraded to gain it: requiring it before the
  // migration runs would report every pre-v6 ledger as unreadable. Every table the older shape should
  // already have is still required, so a genuinely broken file is still reported. The facts come from
  // `LEDGER_TABLES_ADDED_IN` alone, and `LEDGER_TABLES` is built from that same object, so a new table
  // cannot be registered on one side only.
  const requiredTables = LEDGER_TABLES.filter((table) => introducedIn(table) <= version)
  if (requiredTables.some((table) => !present.has(table))) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
  if (version !== LEDGER_SCHEMA_VERSION) {
    return { kind: 'migrate', from: version as UpgradeSource }
  }
  // The stamp alone does not make a ledger ours: a file that says v5 but lacks a column would read
  // as ready and then fail on the first query naming it, one statement at a time, at run time. A
  // missing column is a schema mismatch, so it is reported here and never silently accepted.
  const missing = missingColumns(db)
  if (missing.length > 0) {
    throw new Error(STEWARD_LEDGER_UNREADABLE, {
      cause: new Error(`ledger is stamped v${version} but lacks ${missing.join(', ')}`)
    })
  }
  return { kind: 'ready' }
}

/** Every expected column the ledger file does not actually have, as `table.column`, in schema order. */
function missingColumns(db: SyncDatabase): string[] {
  const missing: string[] = []
  for (const table of LEDGER_TABLES) {
    const present = new Set(
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => String(row.name))
    )
    for (const column of LEDGER_TABLE_COLUMNS[table]) {
      if (!present.has(column)) {
        missing.push(`${table}.${column}`)
      }
    }
  }
  return missing
}

/**
 * Whether the file now reads as this build's schema. Used only after a migration failed: a ledger
 * another process just finished migrating is indistinguishable from a migration that broke, except
 * by asking what the file looks like now. Exported so that decision can be tested on its own — the
 * interleaving it exists for cannot be scheduled from a single thread.
 */
export function isAtCurrentSchema(db: SyncDatabase): boolean {
  try {
    return inspectLedger(db).kind === 'ready'
  } catch {
    return false
  }
}

function asUnreadable(error: unknown): Error {
  // Reuse the repository's corruption classifier (SQLITE_CORRUPT / SQLITE_NOTADB errcodes); node:sqlite
  // carries `errcode` on the error itself, so matching message text was both redundant and wrong.
  if (isSqliteCorruption(error)) {
    return new Error(STEWARD_LEDGER_UNREADABLE, { cause: error })
  }
  // Directory exists but is inaccessible, file is locked by an incompatible reader, etc.: surface the real cause.
  return error instanceof Error ? error : new Error(String(error))
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** How many times, and how far apart, the journal-mode switch retries while the file is busy. */
const WAL_SWITCH_ATTEMPTS = 3
const WAL_SWITCH_DELAY_MS = 25

/**
 * Switch the file to WAL, tolerating a file another process is still working on. WAL is a concurrency
 * setting, not part of the schema: `PRAGMA journal_mode = WAL` needs an exclusive lock and SQLite
 * answers SQLITE_BUSY *immediately* — it does not honour `busy_timeout` — so a second process that is
 * migrating right now makes the switch fail at once. Staying in rollback-journal mode is still
 * correct, only less concurrent, and the next opener of an idle file completes the switch; a build
 * that is merely busy must not be reported as an unreadable ledger.
 */
function switchToWal(db: SyncDatabase, dbPath: string): void {
  for (let attempt = 0; attempt <= WAL_SWITCH_ATTEMPTS; attempt += 1) {
    try {
      db.pragma('journal_mode = WAL')
      return
    } catch (error) {
      if (!isDatabaseBusy(error)) {
        throw error
      }
      if (attempt === WAL_SWITCH_ATTEMPTS) {
        // Leaving it silent would hide a file that can stay in rollback-journal mode indefinitely,
        // which now matters because M3 adds a second writer. One line, only on the give-up path.
        console.warn(
          `[steward] ledger at ${dbPath} is busy; opened it in rollback-journal mode until the next open`
        )
        return
      }
      // Synchronous on purpose: opening a ledger is synchronous and the caller owns the connection.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAL_SWITCH_DELAY_MS)
    }
  }
}

function isDatabaseBusy(error: unknown): boolean {
  const errcode = error instanceof Error && 'errcode' in error ? error.errcode : undefined
  const code = typeof errcode === 'number' ? errcode & 0xff : undefined
  // SQLITE_BUSY (5) and SQLITE_LOCKED (6): another connection holds the file, which is not a verdict.
  return code === 5 || code === 6
}

function configurePragmas(db: SyncDatabase): void {
  // Connection-level settings: none of these rewrite the file, so a file that is not a ledger stays
  // byte-for-byte untouched. busy_timeout goes first so a locked file waits rather than reporting
  // SQLITE_BUSY before the probe has a chance to run.
  db.pragma('busy_timeout = 5000')
  db.pragma('foreign_keys = ON')
  // `synchronous` reads the header and is where a non-database file is rejected (errcode 26).
  db.pragma('synchronous = FULL')
  db.pragma('checkpoint_fullfsync = ON')
}

function runTransaction(db: SyncDatabase, operation: () => void): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    operation()
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // SQLite already rolled the transaction back (e.g. after a fatal I/O error).
    }
    throw error
  }
}

function createLedgerSchema(db: SyncDatabase): void {
  runTransaction(db, () => {
    db.exec(CREATE_LEDGER_SQL)
    db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION}`)
  })
}

/** Upgrade an older ledger in place, one step at a time. A failure rolls back and propagates unchanged: the ledger is never rebuilt. */
function migrateLedgerSchema(db: SyncDatabase, from: UpgradeSource): void {
  runTransaction(db, () => {
    applyMigrationSteps(db, from)
  })
}

/**
 * The steps of one upgrade, run inside a transaction **the caller owns**, with the stamp as their last
 * write. Exported for the one migration that must decide something after taking the write lock: the
 * drain point has to be read under the same lock that protects the upgrade, or a run started in
 * between is migrated under (see `ledger-transition.ts`).
 */
export function applyMigrationSteps(db: SyncDatabase, from: UpgradeSource): void {
  for (const step of MIGRATION_STEPS[from]) {
    // Columns are data, applied by a probe: the steps a concurrent opener can race on are exactly the
    // `ADD COLUMN` ones, and the loser must find each column already there and move on. The SQL of such
    // a step, when it has any, runs first (idempotent by construction).
    if (step.sql.trim() !== '') {
      db.exec(step.sql)
    }
    if (step.columns) {
      addMissingColumns(db, step.columns)
    }
  }
  // The stamp is the last write of the transaction: a file never claims v9 before it has v9's shape.
  db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION}`)
}

/**
 * Run one `ALTER TABLE ... ADD COLUMN` per column the ledger does not have yet, exactly as declared
 * (type, NOT NULL, default). The probe happens inside the caller's transaction, so after a concurrent
 * winner's COMMIT the loser sees the column and skips its ALTER instead of reporting a duplicate
 * column name.
 */
function addMissingColumns(db: SyncDatabase, columns: readonly LedgerColumn[]): void {
  for (const column of columns) {
    if (hasColumn(db, column.table, column.column)) {
      continue
    }
    db.exec(`ALTER TABLE ${column.table} ADD COLUMN ${columnDefinitionSql(column)}`)
  }
}

function hasColumn(db: SyncDatabase, table: string, column: string): boolean {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => String(row.name) === column)
}

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { hardenSqliteDatabaseFiles } from '../../sqlite/harden-database-files'
import { isSqliteCorruption } from '../../sqlite/sqlite-read-failure'
import SyncDatabase from '../../sqlite/sync-database'
import { STEWARD_LEDGER_UNREADABLE } from './errors'
import {
  CREATE_LEDGER_SQL,
  LEDGER_SCHEMA_VERSION,
  LEDGER_TABLE_COLUMNS,
  LEDGER_TABLES,
  LEDGER_TABLES_ADDED_IN_V6,
  MIGRATE_V1_TO_V2_SQL,
  MIGRATE_V2_TO_V3_SQL,
  MIGRATE_V3_TO_V4_SQL,
  MIGRATE_V4_TO_V5_SQL,
  MIGRATE_V5_TO_V6_SQL,
  MIGRATE_V6_TO_V7_COLUMNS,
  MIGRATE_V6_TO_V7_SQL
} from './schema'

/**
 * Open (and if needed create or migrate) the ledger file. Returns the open connection; the caller
 * owns it. Any failure leaves the file exactly as it was: the ledger is never rebuilt or truncated.
 */
export function openLedgerDatabase(dbPath: string): SyncDatabase {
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
    if (inspection.kind === 'migrate') {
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
      db.pragma('journal_mode = WAL')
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

/** What the probe found; `migrate` carries the version the ledger was stamped with. */
type LedgerInspection = { kind: 'create' | 'ready' } | { kind: 'migrate'; from: LedgerVersion }

/** Every ledger shape this build can upgrade from, oldest first. */
type LedgerVersion = 1 | 2 | 3 | 4 | 5 | 6

/** The upgrade SQL for one step, applied in order. */
const MIGRATION_STEPS: Record<LedgerVersion, readonly string[]> = {
  1: [
    MIGRATE_V1_TO_V2_SQL,
    MIGRATE_V2_TO_V3_SQL,
    MIGRATE_V3_TO_V4_SQL,
    MIGRATE_V4_TO_V5_SQL,
    MIGRATE_V5_TO_V6_SQL,
    MIGRATE_V6_TO_V7_SQL
  ],
  2: [
    MIGRATE_V2_TO_V3_SQL,
    MIGRATE_V3_TO_V4_SQL,
    MIGRATE_V4_TO_V5_SQL,
    MIGRATE_V5_TO_V6_SQL,
    MIGRATE_V6_TO_V7_SQL
  ],
  3: [MIGRATE_V3_TO_V4_SQL, MIGRATE_V4_TO_V5_SQL, MIGRATE_V5_TO_V6_SQL, MIGRATE_V6_TO_V7_SQL],
  4: [MIGRATE_V4_TO_V5_SQL, MIGRATE_V5_TO_V6_SQL, MIGRATE_V6_TO_V7_SQL],
  5: [MIGRATE_V5_TO_V6_SQL, MIGRATE_V6_TO_V7_SQL],
  6: [MIGRATE_V6_TO_V7_SQL]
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
  // Any other stamp (foreign database, newer build) is reported instead of written over.
  if (
    version !== 1 &&
    version !== 2 &&
    version !== 3 &&
    version !== 4 &&
    version !== 5 &&
    version !== 6 &&
    version !== LEDGER_SCHEMA_VERSION
  ) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }

  const present = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name))
  )
  // v6 adds a table, and an older ledger is upgraded to gain it: requiring it before the migration
  // runs would report every pre-v6 ledger as unreadable. Every table the older shape should already
  // have is still required, so a genuinely broken file is still reported.
  const addedLater = new Set<string>(LEDGER_TABLES_ADDED_IN_V6)
  const requiredTables =
    version === LEDGER_SCHEMA_VERSION
      ? LEDGER_TABLES
      : LEDGER_TABLES.filter((table) => !addedLater.has(table))
  if (requiredTables.some((table) => !present.has(table))) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
  if (version !== LEDGER_SCHEMA_VERSION) {
    return { kind: 'migrate', from: version }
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
function migrateLedgerSchema(db: SyncDatabase, from: LedgerVersion): void {
  runTransaction(db, () => {
    for (const step of MIGRATION_STEPS[from]) {
      // The v7 step is the one a concurrent opener can race on: two processes upgrading the same v6
      // file both run it, and only the `PRAGMA table_info` probe keeps the loser's ALTER from failing
      // on a column the winner had just added. Everything before it was idempotent SQL.
      if (step === MIGRATE_V6_TO_V7_SQL) {
        addMissingColumns(db, MIGRATE_V6_TO_V7_COLUMNS)
        continue
      }
      db.exec(step)
    }
    db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION}`)
  })
}

/**
 * Run one `ALTER TABLE ... ADD COLUMN` per column the ledger does not have yet. The probe happens
 * inside the caller's transaction, so after a concurrent winner's COMMIT the loser sees the column
 * and skips its ALTER instead of reporting a duplicate column name.
 */
function addMissingColumns(
  db: SyncDatabase,
  columns: readonly { table: string; column: string }[]
): void {
  for (const { table, column } of columns) {
    const present = new Set(
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => String(row.name))
    )
    if (present.has(column)) {
      continue
    }
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER`)
  }
}

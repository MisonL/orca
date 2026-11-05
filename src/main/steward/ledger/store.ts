import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getAppEnvironment } from '../../../shared/app-environment'
import SyncDatabase from '../../sqlite/sync-database'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import { CREATE_LEDGER_SQL, LEDGER_SCHEMA_VERSION, LEDGER_TABLES } from './schema'
import type { RunState, StewardRun } from './types'

/** Thrown when the file at the ledger path cannot be read as a steward ledger. The file is never repaired, truncated or replaced: the ledger is the only record of what happened. */
export const STEWARD_LEDGER_UNREADABLE = 'steward_ledger_unreadable'

export type LedgerStore = {
  close(): void
  getSchemaVersion(): number
  listOpenRuns(): StewardRun[]
}

export const LEDGER_FILE_NAME = 'steward-ledger.db'

/** Ledger location inside the Orca user data directory; `baseDir` exists so tests (and headless hosts) can point at a temporary directory. */
export function defaultLedgerPath(baseDir?: string): string {
  return join(baseDir ?? getAppEnvironment().getPath('userData'), LEDGER_FILE_NAME)
}

export function openLedger(dbPath: string): LedgerStore {
  const inMemory = dbPath === ':memory:'
  if (!inMemory) {
    // SQLite will not create the parent directory itself.
    mkdirSync(dirname(dbPath), { recursive: true })
  }

  const db = new SyncDatabase(dbPath)
  try {
    // node:sqlite accepts a non-database file without complaint; the corruption only surfaces at the first query.
    // Probe before any write-shaped pragma so an unreadable file is left byte-for-byte untouched.
    const fresh = inspectLedger(db)
    applyPragmas(db, inMemory)
    if (fresh) {
      createLedgerSchema(db)
    }
    return new SqliteLedgerStore(db)
  } catch (error) {
    db.close()
    throw error
  }
}

class SqliteLedgerStore implements LedgerStore {
  private closed = false

  constructor(private readonly db: SyncDatabase) {}

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.db.close()
  }

  getSchemaVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get()
    return Number(row?.user_version ?? 0)
  }

  listOpenRuns(): StewardRun[] {
    const rows = this.db
      .prepare(
        `SELECT id, taskId, agent, providerSessionId, launchCommand, cwd, environmentId, state, startedAt, endedAt
           FROM steward_runs
          WHERE state NOT IN ('finished', 'failed')
          ORDER BY startedAt ASC, id ASC`
      )
      .all()
    return rows.map(toStewardRun)
  }
}

function toStewardRun(row: SqliteRow): StewardRun {
  return {
    id: String(row.id),
    taskId: String(row.taskId),
    agent: toAgent(row.agent),
    providerSessionId: toNullableString(row.providerSessionId),
    launchCommand: String(row.launchCommand),
    cwd: String(row.cwd),
    environmentId: String(row.environmentId),
    state: toRunState(row.state),
    startedAt: Number(row.startedAt),
    endedAt: row.endedAt === null || row.endedAt === undefined ? null : Number(row.endedAt)
  }
}

// Columns are untyped at the SQLite boundary; refuse values this build cannot represent instead of coercing a corrupt row.
function toAgent(value: SqliteRow[string]): StewardRun['agent'] {
  if (value === 'claude') {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

function toRunState(value: SqliteRow[string]): RunState {
  if (
    value === 'running' ||
    value === 'finished' ||
    value === 'failed' ||
    value === 'needs-human'
  ) {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

function toNullableString(value: SqliteRow[string]): string | null {
  return value === null || value === undefined ? null : String(value)
}

/** True when the file holds no ledger yet and the schema should be created. */
function inspectLedger(db: SyncDatabase): boolean {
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

  // A zero-byte or freshly created file: user_version 0 and no tables. Anything else that is not stamped with this build's version is foreign or damaged, so report it instead of writing over it.
  if (version === 0 && tableCount === 0) {
    return true
  }
  if (version !== LEDGER_SCHEMA_VERSION) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }

  const present = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name))
  )
  if (LEDGER_TABLES.some((table) => !present.has(table))) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
  return false
}

// Mirrors the cache layer's corruption signature; node:sqlite reports these as ERR_SQLITE_ERROR and only in the message.
const UNREADABLE_DATABASE =
  /SQLITE_NOTADB|SQLITE_CORRUPT|file is not a database|database disk image is malformed/i

function asUnreadable(error: unknown): Error {
  if (error instanceof Error && UNREADABLE_DATABASE.test(error.message)) {
    return new Error(STEWARD_LEDGER_UNREADABLE, { cause: error })
  }
  // Directory exists but is inaccessible, file is locked by an incompatible reader, etc.: surface the real cause.
  return error instanceof Error ? error : new Error(String(error))
}

function applyPragmas(db: SyncDatabase, inMemory: boolean): void {
  // Another process may briefly hold the write lock; wait rather than fail the whole open.
  db.pragma('busy_timeout = 5000')
  if (!inMemory) {
    // Readers (recovery, UI) see committed state while a writer publishes atomically.
    db.pragma('journal_mode = WAL')
  }
  db.pragma('synchronous = NORMAL')
}

function createLedgerSchema(db: SyncDatabase): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(CREATE_LEDGER_SQL)
    db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION}`)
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

import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import SyncDatabase from '../../sqlite/sync-database'
import { STEWARD_LEDGER_UNREADABLE } from './errors'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { LEDGER_FILE_NAME, ledgerStoreOn, type LedgerReader } from './store'

/** Whether a ledger file is already present. Read-only callers check first so a read never creates one. */
export function ledgerFileExists(dbPath: string): boolean {
  return existsSync(dbPath)
}

/**
 * Read a ledger without touching the file at `dbPath`. The ledger is copied to a private temporary
 * directory first and the copy is read there, because no connection to the original is free of side
 * effects: the ledger is a WAL database, and even `readonly: true` makes SQLite create `-wal`/`-shm`
 * beside it (measured on a cleanly closed ledger: both appear), then rewrite `-shm` on a ledger that
 * crashed with frames still to replay. A crash matrix has to observe exactly that state, so the
 * original directory is left byte-for-byte as it was, including its file list.
 *
 * The copy is a file-level snapshot taken without a lock on the writer, not the SQLite backup API:
 * under an app that is writing right now the snapshot can be a moment old. That is enough to read a
 * ledger after a crash, which is what this is for, but it is not a consistent backup.
 *
 * Only the database and its `-wal` are copied. The `-shm` is a lock and wal-index file: SQLite
 * rebuilds it for the copy from the copied WAL, and a copied one could name frames that never made
 * it into the copy.
 */
export function openLedgerReadOnly(dbPath: string): LedgerReader {
  let directory: string
  try {
    directory = mkdtempSync(join(tmpdir(), 'orca-steward-ledger-'))
  } catch (error) {
    throw unreadable(error)
  }
  const cleanup = (): void => rmSync(directory, { recursive: true, force: true })
  try {
    copyLedgerForReading(dbPath, directory)
    return readerOver(join(directory, LEDGER_FILE_NAME), cleanup)
  } catch (error) {
    cleanup()
    throw unreadable(error)
  }
}

/** Snapshot the durable part of the ledger: the database file and the frames it has not checkpointed. */
function copyLedgerForReading(dbPath: string, directory: string): void {
  // The WAL goes first on purpose. A checkpoint landing between the two copies can only be ahead of
  // the database file, never behind it: the frames the copy still holds are ones the database copy
  // already contains, and replaying those is idempotent. Copying the database first would instead
  // drop their committed frames from both files.
  const walPath = `${dbPath}-wal`
  if (existsSync(walPath)) {
    copyFileSync(walPath, join(directory, `${LEDGER_FILE_NAME}-wal`))
  }
  copyFileSync(dbPath, join(directory, LEDGER_FILE_NAME))
}

/** Open the snapshot and check it is a ledger this build understands; unknown versions are reported, never migrated. */
function readerOver(dbPath: string, cleanup: () => void): LedgerReader {
  let db: SyncDatabase
  try {
    // The snapshot is ours, so it may be opened writable: replaying a copied WAL is itself a write.
    // `query_only` still refuses every statement that would change a row, and `fileMustExist` keeps
    // a vanished snapshot from being replaced by an empty database.
    db = new SyncDatabase(dbPath, { fileMustExist: true })
  } catch (error) {
    throw unreadable(error)
  }
  try {
    db.pragma('busy_timeout = 5000')
    db.pragma('query_only = ON')
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (version !== LEDGER_SCHEMA_VERSION) {
      throw new Error(
        `${STEWARD_LEDGER_UNREADABLE}: ledger schema version ${version} is not ${LEDGER_SCHEMA_VERSION}, so this build cannot read it`
      )
    }
    return withCleanup(ledgerStoreOn(db), cleanup)
  } catch (error) {
    db.close()
    throw unreadable(error)
  }
}

/** Close the snapshot's connection, then remove the snapshot directory whatever the close did. */
function withCleanup(reader: LedgerReader, cleanup: () => void): LedgerReader {
  return {
    close: () => {
      try {
        reader.close()
      } finally {
        cleanup()
      }
    },
    getSchemaVersion: () => reader.getSchemaVersion(),
    listOpenRuns: () => reader.listOpenRuns(),
    listRuns: (options) => reader.listRuns(options),
    getRun: (id) => reader.getRun(id),
    listEvents: (runId, limit) => reader.listEvents(runId, limit),
    findRouterDispatchRun: (runId) => reader.findRouterDispatchRun(runId),
    listProjects: () => reader.listProjects(),
    listProjectEvents: (projectId, limit) => reader.listProjectEvents(projectId, limit),
    listDecisions: (options) => reader.listDecisions(options),
    getDecision: (id) => reader.getDecision(id),
    listTasks: () => reader.listTasks(),
    listSuggestions: (projectId) => reader.listSuggestions(projectId),
    listDismissedSuggestions: (projectId, limit) =>
      reader.listDismissedSuggestions(projectId, limit),
    costUnavailable: () => reader.costUnavailable()
  }
}

/** Every failure to read the ledger is the ledger-unreadable family, with the driver's own reason attached. */
function unreadable(error: unknown): Error {
  if (error instanceof Error && error.message.includes(STEWARD_LEDGER_UNREADABLE)) {
    return error
  }
  const reason = error instanceof Error ? error.message : String(error)
  return new Error(`${STEWARD_LEDGER_UNREADABLE}: ${reason}`, { cause: error })
}

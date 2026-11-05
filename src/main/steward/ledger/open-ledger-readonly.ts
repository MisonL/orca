import { existsSync } from 'node:fs'
import SyncDatabase from '../../sqlite/sync-database'
import { STEWARD_LEDGER_UNREADABLE } from './errors'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { ledgerStoreOn, type LedgerStore } from './store'

/** Whether a ledger file is already present. Read-only callers check first so opening never creates one. */
export function ledgerFileExists(dbPath: string): boolean {
  return existsSync(dbPath)
}

/**
 * Open an existing ledger for reading only. Deliberately not `openLedgerDatabase`: an inspection
 * must not create a missing file, upgrade an older schema, re-permission anything, or switch the
 * journal mode, so opening and reading leave the ledger byte-for-byte as it was. `query_only` makes
 * that a database guarantee instead of a convention, and a schema this build does not know is
 * reported rather than written over.
 *
 * `fileMustExist` is what keeps a read from materializing an empty database when the file is gone.
 * The connection is not opened with `readonly: true` on purpose: SQLite refuses a read-only open of
 * a WAL database that still needs its WAL recovered, which is exactly the state a crash leaves it in.
 */
export function openLedgerReadOnly(dbPath: string): LedgerStore {
  let db: SyncDatabase
  try {
    db = new SyncDatabase(dbPath, { fileMustExist: true })
  } catch (error) {
    throw unreadable(error)
  }

  try {
    // Wait out a writer instead of failing on the first lock, then refuse every statement that writes.
    db.pragma('busy_timeout = 5000')
    db.pragma('query_only = ON')
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (version !== LEDGER_SCHEMA_VERSION) {
      throw new Error(
        `${STEWARD_LEDGER_UNREADABLE}: ledger schema version ${version} is not ${LEDGER_SCHEMA_VERSION}, so this build cannot read it`
      )
    }
    return ledgerStoreOn(db)
  } catch (error) {
    db.close()
    throw unreadable(error)
  }
}

/** Every failure to read the file is the ledger-unreadable family, with the driver's own reason attached. */
function unreadable(error: unknown): Error {
  if (error instanceof Error && error.message.includes(STEWARD_LEDGER_UNREADABLE)) {
    return error
  }
  const reason = error instanceof Error ? error.message : String(error)
  return new Error(`${STEWARD_LEDGER_UNREADABLE}: ${reason}`, { cause: error })
}

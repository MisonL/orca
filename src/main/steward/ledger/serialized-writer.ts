import type SyncDatabase from '../../sqlite/sync-database'
import { STEWARD_LEDGER_CLOSED } from './errors'

/**
 * The write funnel shared by every ledger writer. Kept apart from the ledger API so the API file
 * stays readable: what lives here is only "how a write is made safe", never "what is written".
 */
export abstract class SerializedLedgerWriter {
  private closed = false
  private writeInProgress = false

  /**
   * The connection every write in this chain goes through. Also the one handle that knows the file it
   * was opened on: code that must open the same ledger again (the lease's own connection) asks
   * `ledgerDatabasePathOf` rather than re-deriving the path.
   */
  constructor(protected readonly db: SyncDatabase) {}

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.db.close()
  }

  protected assertOpen(): void {
    if (this.closed) {
      throw new Error(STEWARD_LEDGER_CLOSED)
    }
  }

  /**
   * The single funnel every write goes through. `node:sqlite` is synchronous, so statements from
   * this process cannot interleave; the re-entry guard turns the one case that could (a write
   * issued from inside another write) into an error instead of a torn transaction. `BEGIN
   * IMMEDIATE` takes the database write lock up front, which is what actually serializes writers
   * across connections.
   */
  protected runSerializedWrite<T>(operation: () => T): T {
    this.assertOpen()
    if (this.writeInProgress) {
      throw new Error('steward ledger write overlapped another write')
    }
    this.writeInProgress = true
    try {
      // BEGIN belongs inside the try: it can fail on its own (lock contention, closed file), and
      // the guard must be reset on that path too or every later write would report "overlapped".
      this.db.exec('BEGIN IMMEDIATE')
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // SQLite already rolled the transaction back (e.g. after a fatal I/O error).
        }
      }
      throw error
    } finally {
      this.writeInProgress = false
    }
  }
}

/** The file a store's connection was opened on; `undefined` for an in-memory database. */
export function ledgerDatabasePathOf(store: unknown): string | undefined {
  const db = (store as { db?: SyncDatabase }).db
  return db?.path
}

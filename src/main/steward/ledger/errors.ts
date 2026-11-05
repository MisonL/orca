/** Thrown when the file at the ledger path cannot be read as a steward ledger. The file is never repaired, truncated or replaced: the ledger is the only record of what happened. */
export const STEWARD_LEDGER_UNREADABLE = 'steward_ledger_unreadable'

/** Thrown by every method called after `close()`; the raw driver error ("database is not open") must not leak. */
export const STEWARD_LEDGER_CLOSED = 'steward_ledger_closed'

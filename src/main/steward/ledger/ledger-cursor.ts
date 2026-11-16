/**
 * The ledger's own monotone cursor (M4 design §6.4, C-M4-18's `sinceAt`).
 *
 * The remote read's incremental cursor cannot be a wall clock: the ledger rewrites rows in place (a
 * pending decision becomes applied, a card becomes handled), so `at > sinceAt` misses a rewrite that
 * lands in the millisecond the client already saw, and misses everything after the system clock steps
 * back. Every stamp comes from `steward_cursor.value`, advanced inside the writer's own transaction —
 * the same transaction that writes the row — so "stamped" and "committed" are one fact.
 */
import type SyncDatabase from '../../sqlite/sync-database'

/** The cursor's row name in `steward_cursor`. */
export const LEDGER_CURSOR_NAME = 'updatedAt'

/**
 * Advance the cursor once and return the new value. Must run inside the caller's write transaction:
 * a standalone read-modify-write could interleave with another writer's and hand two rows the same
 * stamp, which a `> sinceAt` reader would then skip.
 */
export function nextUpdatedAt(db: SyncDatabase): number {
  db.prepare('UPDATE steward_cursor SET value = value + 1 WHERE name = ?').run(LEDGER_CURSOR_NAME)
  const row = db.prepare('SELECT value FROM steward_cursor WHERE name = ?').get(LEDGER_CURSOR_NAME)
  if (row === undefined) {
    throw new Error('steward_cursor has no updatedAt row; the ledger migration did not run')
  }
  return Number(row.value)
}

/** The cursor as it stands — what a remote client passes back as `sinceAt` next time. */
export function currentUpdatedAt(db: SyncDatabase): number {
  const row = db.prepare('SELECT value FROM steward_cursor WHERE name = ?').get(LEDGER_CURSOR_NAME)
  return row === undefined ? 0 : Number(row.value)
}

/**
 * Stamp the rows a statement matching `where` touches with one fresh cursor value. The stamp is the
 * same for a batch (a single UPDATE is one change to every row it matches), which is what keeps the
 * cursor's meaning "this many writes happened", not "this many rows exist".
 */
export function stampRows(
  db: SyncDatabase,
  table: 'steward_decisions' | 'steward_project_events',
  where: string,
  params: readonly (string | number | null)[]
): number {
  const stamp = nextUpdatedAt(db)
  db.prepare(`UPDATE ${table} SET updatedAt = ? WHERE ${where}`).run(stamp, ...params)
  return stamp
}

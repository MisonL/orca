/**
 * The one router per ledger (M4 design §6.1, C-M4-5), as a compare-and-swap on `steward_lease`.
 *
 * Two shapes compete for the same file: the daemon (`orca serve --supervise` → orcad) and the
 * desktop window. Whoever holds the lease is the only process that may judge and write decisions;
 * the other reads through RPC and stays a viewer. Correctness here is `fencing`, not the TTL and not
 * the pid: a holder whose heartbeat stopped for a moment (a sleep, a long GC pause) can wake up and
 * still believe it owns the lease, and only a monotonically increasing token makes its next write
 * fail at the ledger instead of landing beside the new owner's.
 *
 * The lease row is `id = 1` (the table's CHECK), so "acquire" is an UPDATE against the fencing token
 * the caller read — `changes === 1` is the only evidence that this process now owns the file. A row
 * nobody has ever written is created here, once, under the same `BEGIN IMMEDIATE`.
 *
 * The pid is a heuristic for *reducing* wrong takeovers (a live holder with a fresh heartbeat is not
 * taken over before its TTL anyway); it is recorded for the holder's own diagnostics and is never
 * what decides a write.
 */
import type SyncDatabase from '../../sqlite/sync-database'

/** How long a heartbeat is trusted. A holder that misses this window may be taken over (§6.1). */
export const LEASE_TTL_MS = 60_000

/** How often a holder renews. Three beats fit inside one TTL, so two missed beats are tolerated. */
export const LEASE_HEARTBEAT_MS = 20_000

/**
 * How often a viewer host (desktop window or orcad) re-attempts the lease (§6.1, Ruling 2). A dead
 * holder frees the lease at once; a live holder that stopped beating frees it after the TTL.
 */
export const LEASE_RETRY_MS = LEASE_HEARTBEAT_MS

export type LeaseRow = {
  holder: string
  pid: number
  fencing: number
  heartbeatAt: number
}

export type LeaseAcquisition =
  | { acquired: true; fencing: number }
  | { acquired: false; reason: 'held'; holder: string; heartbeatAt: number; fencing: number }

/** The current row, or null when nobody has ever held the lease (a v9 file right after migration). */
export function readLease(db: SyncDatabase): LeaseRow | null {
  const row = db
    .prepare('SELECT holder, pid, fencing, heartbeatAt FROM steward_lease WHERE id = 1')
    .get()
  if (row === undefined) {
    return null
  }
  return {
    holder: String(row.holder),
    pid: Number(row.pid),
    fencing: Number(row.fencing),
    heartbeatAt: Number(row.heartbeatAt)
  }
}

/**
 * Take the lease if `expectedFencing` is still current and the previous heartbeat is older than
 * `staleBefore`. A missing row is created with fencing 1, under the same write lock as the UPDATE
 * path, so two processes racing a fresh ledger cannot both see "no row" and both insert.
 */
export function acquireLease(
  db: SyncDatabase,
  holder: string,
  pid: number,
  now: number,
  staleBefore: number,
  expectedFencing: number
): LeaseAcquisition {
  db.exec('BEGIN IMMEDIATE')
  try {
    const current = readLease(db)
    if (current === null) {
      // First holder of a fresh ledger. `INSERT OR IGNORE` keeps a concurrent creator honest: if the
      // other process won the insert, this one falls through to the "held" answer below.
      const { changes } = db
        .prepare(
          'INSERT OR IGNORE INTO steward_lease (id, holder, pid, fencing, heartbeatAt) VALUES (1, ?, ?, 1, ?)'
        )
        .run(holder, pid, now)
      if (Number(changes) === 1) {
        db.exec('COMMIT')
        return { acquired: true, fencing: 1 }
      }
      const winner = readLease(db)
      db.exec('COMMIT')
      return held(winner, expectedFencing)
    }
    const { changes } = db
      .prepare(
        `UPDATE steward_lease SET holder = ?, pid = ?, fencing = fencing + 1, heartbeatAt = ?
         WHERE id = 1 AND fencing = ? AND heartbeatAt < ?`
      )
      .run(holder, pid, now, expectedFencing, staleBefore)
    if (Number(changes) === 1) {
      db.exec('COMMIT')
      return { acquired: true, fencing: current.fencing + 1 }
    }
    const after = readLease(db)
    db.exec('COMMIT')
    return held(after, expectedFencing)
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}

function held(row: LeaseRow | null, expectedFencing: number): LeaseAcquisition {
  return {
    acquired: false,
    reason: 'held',
    holder: row?.holder ?? '',
    heartbeatAt: row?.heartbeatAt ?? 0,
    fencing: row?.fencing ?? expectedFencing
  }
}

/**
 * Renew: `true` means this process still owns the lease with the token it was handed. `false` means
 * it was taken over — the caller must stop judging and stop writing, immediately and permanently.
 * `'busy'` is the third answer on purpose: the write lock belongs to someone else for a moment, which
 * is not a takeover, and treating it as one would make every contended write a self-destruct.
 */
export function heartbeatLease(
  db: SyncDatabase,
  holder: string,
  fencing: number,
  now: number
): true | false | 'busy' {
  try {
    const { changes } = db
      .prepare(
        'UPDATE steward_lease SET heartbeatAt = ? WHERE id = 1 AND holder = ? AND fencing = ?'
      )
      .run(now, holder, fencing)
    return Number(changes) === 1
  } catch (error) {
    // `node:sqlite` reports contention with `code: 'ERR_SQLITE_ERROR'` and only the message names
    // the lock state, so the message is part of the contract here — 'SQLITE_BUSY' is checked too in
    // case a newer runtime starts attaching it.
    const code = (error as { code?: unknown }).code
    const message = error instanceof Error ? error.message.toLowerCase() : ''
    if (
      (typeof code === 'string' && code.startsWith('SQLITE_BUSY')) ||
      message.includes('database is locked') ||
      message.includes('database table is locked') ||
      message.includes('sqlite_busy')
    ) {
      return 'busy'
    }
    throw error
  }
}

/**
 * The check every decision/dispatch transaction makes before it writes (§6.1 item 3): is this token
 * still the ledger's current one? Read inside the caller's own transaction, so a takeover that lands
 * before the commit turns into a rollback rather than a write beside the new owner's.
 */
export function holdsLease(db: SyncDatabase, fencing: number): boolean {
  const row = db.prepare('SELECT fencing FROM steward_lease WHERE id = 1').get()
  return row !== undefined && Number(row.fencing) === fencing
}

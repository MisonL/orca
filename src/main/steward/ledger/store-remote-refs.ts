/**
 * The random remote references (`steward_remote_refs`, M4 design §6.4, C-M4-18).
 *
 * A ref is `'ref-' + 22 bytes base64url` (~132 bits): random, not derived from the internal id, so
 * neither a path nor an enumerable origin key can be recovered from it. Three ref types keep the two
 * identities apart on purpose — one external object (an `origin`) can own several decisions, so a
 * decision-level ref must never double as the object-level identity.
 *
 * Allocation is get-or-create under one `BEGIN IMMEDIATE`: two readers racing the same project must
 * end with one ref, because the UNIQUE constraints (and the `INSERT … ON CONFLICT DO NOTHING`) are
 * what makes "stable across restarts" true rather than a lucky cache.
 */
import { randomBytes } from 'node:crypto'
import type SyncDatabase from '../../sqlite/sync-database'
import type { StewardRemoteRef } from '../../../shared/steward-remote-types'

export type RemoteRefType = 'project' | 'origin' | 'decision'

const REF_TYPE_LABEL: Record<RemoteRefType, string> = {
  project: 'Project',
  origin: 'Origin',
  decision: 'Decision'
}

/** 22 bytes → 30 base64url chars, no padding. */
export function newRemoteRef(): StewardRemoteRef {
  return `ref-${randomBytes(22).toString('base64url')}`
}

/**
 * The ref for `refKey` of `refType`, created on first sight. `now` is the row's `at` — the ref table
 * records when a mapping was first handed out, which is diagnostics, not ordering.
 */
export function remoteRefFor(
  db: SyncDatabase,
  refType: RemoteRefType,
  refKey: string,
  now: number
): StewardRemoteRef {
  const existing = lookupRemoteRef(db, refType, refKey)
  if (existing !== null) {
    return existing
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    // Two readers can both miss the SELECT above and reach here; the loser's insert is ignored and
    // it reads back the winner's row, so the answer is one ref per key, always.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const ref = newRemoteRef()
      const { changes } = db
        .prepare(
          'INSERT INTO steward_remote_refs (refType, refKey, ref, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'
        )
        .run(refType, refKey, ref, now)
      if (Number(changes) === 1) {
        db.exec('COMMIT')
        return ref
      }
      const raced = lookupRemoteRef(db, refType, refKey)
      if (raced !== null) {
        db.exec('COMMIT')
        return raced
      }
      // The conflict was on `(refType, ref)` — a fresh-random collision, astronomically unlikely —
      // not on the key. Draw again.
    }
    throw new Error(`steward remote ref allocation gave up for ${refType}:${refKey}`)
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}

/** The ref already handed out for `refKey`, or null. Never creates one: a read must not grow the table. */
export function lookupRemoteRef(
  db: SyncDatabase,
  refType: RemoteRefType,
  refKey: string
): StewardRemoteRef | null {
  const row = db
    .prepare('SELECT ref FROM steward_remote_refs WHERE refType = ? AND refKey = ?')
    .get(refType, refKey)
  return row === undefined ? null : String(row.ref)
}

/**
 * The internal key behind a ref, or null. This is the closure `steward.control` needs (§6.4): the
 * observer submits a `projectRef`, the owner translates it here, and an unknown ref is refused rather
 * than treated as an id.
 */
export function refKeyOf(db: SyncDatabase, refType: RemoteRefType, ref: string): string | null {
  const row = db
    .prepare('SELECT refKey FROM steward_remote_refs WHERE refType = ? AND ref = ?')
    .get(refType, ref)
  return row === undefined ? null : String(row.refKey)
}

/**
 * The shape test the remote boundary applies to anything it is about to hand out that claims to be a
 * ref: an own string matching the format, not something that merely starts with `ref-`.
 */
export function isRemoteRef(value: unknown): value is StewardRemoteRef {
  return typeof value === 'string' && /^ref-[A-Za-z0-9_-]{30,}$/.test(value)
}

/** The message for a ref of the wrong kind; it names the kind so a client bug is diagnosable. */
export function unknownRefMessage(refType: RemoteRefType, ref: string): string {
  return `Unknown ${REF_TYPE_LABEL[refType]} reference '${ref}'`
}

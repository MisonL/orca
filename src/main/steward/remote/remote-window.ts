/**
 * The window and cursor rules every remote read shares (M4 design §6.4).
 *
 * A read answers with at most `limit` rows past `sinceAt`, and the answer's cursor must never pass
 * a row it withheld: a client that walks forward on a cursor that leapt over rows loses them for
 * good. Two read styles share the windowing — the stateless pane (no cursor, "what is here now")
 * and the incremental reader (a cursor, "what happened since") — and they cut in opposite
 * directions on purpose; see `rowsAfter`.
 */
import type { StewardRemoteReadArg } from '../../../shared/steward-remote-types'

const DEFAULT_LIMIT = 200
const MAX_LIMIT = 500

/** A class's window: the rows handed over, and whether the cut dropped rows past them. */
export type RowWindow<T> = { rows: T[]; truncated: boolean }

/** Whether a row's cursor is inside the requested window. `null` cursors are pre-v9 and never move. */
export function rowsAfter<T extends { updatedAt?: unknown }>(
  rows: readonly T[],
  arg: StewardRemoteReadArg,
  prefer?: (row: T) => boolean
): RowWindow<T> {
  const since = arg.sinceAt ?? -1
  const limit = Math.min(Math.max(1, arg.limit ?? DEFAULT_LIMIT), MAX_LIMIT)
  const window = rows
    .filter((row) => typeof row.updatedAt === 'number' && row.updatedAt > since)
    .sort((a, b) => Number(a.updatedAt) - Number(b.updatedAt))
  if (arg.sinceAt === undefined) {
    // A stateless client (no cursor — the remote pane) asks what is here now, so an over-full
    // window keeps the newest rows; taking the oldest instead would hide every card newer than the
    // first `limit` on a busy project. Within that, an unanswered card outranks an answered one: a
    // person must not lose the question they have not answered because answered history is newer.
    // The preferred rows are chosen before the cut, or an old unanswered card is already gone by
    // the time anything could rank it.
    const wanted = prefer === undefined ? window : window.filter(prefer)
    const rest = prefer === undefined ? [] : window.filter((row) => !prefer(row))
    const spare = limit - wanted.length
    // `slice(-0)` returns the whole array, so a full quota of preferred rows drops the rest
    // explicitly rather than through a negative zero.
    const kept = spare <= 0 ? wanted.slice(-limit) : [...wanted, ...rest.slice(-spare)]
    kept.sort((a, b) => Number(a.updatedAt) - Number(b.updatedAt))
    return { rows: kept, truncated: window.length > kept.length }
  }
  // A cursor client walks forward from where it stopped, so it keeps the oldest `limit` past the
  // cursor and the answer's cursor advances. It is walking a timeline, not choosing a set: nothing
  // is re-ranked, or the walk would revisit rows it already passed.
  const kept = window.slice(0, limit)
  return { rows: kept, truncated: window.length > kept.length }
}

/**
 * The cursor a client passes back next time: the highest `updatedAt` among the rows actually handed
 * over. It must be read from the window, not the table: a `limit`-truncated answer whose cursor came
 * from a later row would skip every row between the cut and that stamp, and no later read would ever
 * return them.
 */
export function cursorOf(rows: readonly { updatedAt?: unknown }[], sinceAt: number): number {
  let max = sinceAt
  for (const row of rows) {
    if (typeof row.updatedAt === 'number' && row.updatedAt > max) {
      max = row.updatedAt
    }
  }
  return max
}

/**
 * The cursor an answer that merged several independently-windowed classes hands back.
 *
 * A class whose window was cut still has rows above its delivered window, so its `sinceAt` has not
 * moved and the merged cursor may not pass it — the other class' newest row must not pull the
 * shared cursor past rows this class still owes. A class that fit its window whole, or had nothing
 * past `sinceAt` at all, has no withheld row, so its stamp constrains nothing; holding it back
 * would re-deliver rows the client already has on every read.
 */
export function sharedCursor(
  windows: readonly RowWindow<{ updatedAt?: unknown }>[],
  sinceAt: number
): number {
  let cursor = Number.POSITIVE_INFINITY
  for (const window of windows) {
    if (!window.truncated) {
      continue
    }
    const held = cursorOf(window.rows, sinceAt)
    if (held < cursor) {
      cursor = held
    }
  }
  if (Number.isFinite(cursor)) {
    return cursor
  }
  // Nothing withheld: the answer is complete up to its newest delivered row, so the cursor may
  // pass freely. Staying at `sinceAt` here would re-deliver every row the client already holds.
  return cursorOf(
    windows.flatMap((window) => window.rows),
    sinceAt
  )
}

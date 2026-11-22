/**
 * The money a finished attempt actually spent, in the one shape `settleReservation` takes (M4 §9).
 *
 * The reservation charged the day what the attempt was *expected* to cost. Whether anything better
 * replaces that figure is a fact about this build: it can read the transcript scanner's attributed
 * cost only where the scanner runs, and an unattributed run must stay at its reserved figure rather
 * than at zero. The estimate is a size-up, not a ceiling — a run that cost more than it is
 * under-recorded either way — which is why §9 also names those runs instead of letting the number
 * pass as settled fact.
 */

/** What one run is known to have cost, or nothing at all. */
export type CostReading = {
  /** The attributed dollars, or null when nothing could price the run (`run-count`). */
  estimatedUsd: number | null
  source: 'session' | 'tokens' | 'run-count'
}

/** The figure one reservation settles at, and why. */
export type SettledCost =
  | { spentUsd: number; source: 'session' | 'tokens' }
  | { spentUsd: number; source: 'reservation' }

/**
 * The one way a `steward_run_costs` row becomes a reading: raw columns in, folded source and JS
 * number out. Settlement, the reclaim sweep and the briefing's tally all read rows through this
 * function, so the three cannot answer the same question three ways.
 *
 * The fold is not cosmetic. A SQLite REAL column stores text when handed any — `'abc' >= 0` is
 * true in SQL — and an IEEE inf/nan can be stored as a REAL no SQL comparison pins down;
 * `Number()` turns the first back into NaN and the second into a value `isUsd` then refuses. No
 * `WHERE` clause can ask `isUsd`, so the sweep selects rows by identity only and lets this fold
 * decide pricing.
 */
export function costReadingOfRow(
  row: Record<string, unknown> | null | undefined
): CostReading | null {
  if (row === null || row === undefined) {
    return null
  }
  const source = String(row.source)
  return {
    estimatedUsd: row.estimatedUsd === null ? null : Number(row.estimatedUsd),
    source: source === 'session' || source === 'tokens' ? source : 'run-count'
  }
}

/**
 * The dollars a reservation settles for: the reading's figure when there is a real one, and the
 * reserved amount otherwise.
 *
 * A priced figure is **not** clamped to the reservation. The reservation is a size-up used to decide
 * whether the attempt may start; the run itself spends what it spends, and settling it at the larger
 * figure is the only accounting that lets the next claim see the day as it really is.
 */
export function settledUsdOf(reservedUsd: number, reading: CostReading | null): SettledCost {
  if (isPricedReading(reading)) {
    return { spentUsd: reading.estimatedUsd, source: reading.source }
  }
  return { spentUsd: reservedUsd, source: 'reservation' }
}

/**
 * Whether one reading settles a reservation at its own figure, i.e. whether settlement will use
 * it. The briefing's “unpriced” count and the reclaim sweep ask the same question of the same row,
 * so the three cannot drift: a `run-count` row or an unquotable price is unpriced however it was
 * attributed. This is the predicate — narrowed so a caller that branches on it reads a number.
 */
export function isPricedReading(
  reading: CostReading | null
): reading is CostReading & { estimatedUsd: number; source: 'session' | 'tokens' } {
  return reading !== null && reading.source !== 'run-count' && isUsd(reading.estimatedUsd)
}

/** A finite, non-negative dollar figure: anything else is a reading this build cannot quote. */
function isUsd(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Whether a run's end is one at which the reservation is settled. Every terminal outcome settles:
 * accepted and rejected both spent the attempt, `not-verified` ran and could not be verified, and a
 * failed run still burned its tokens. Only the two states that leave a person owing an answer
 * (`needs-human`) or that never spawned at all (the rollback path, which returns the money in its own
 * transaction) are not endings of a spent attempt.
 */
export const SETTLING_OUTCOMES: ReadonlySet<string> = new Set([
  'accepted',
  'rejected',
  'evidence-passed',
  'failed',
  'not-verified'
])

/**
 * The heartbeat period a live run's reservation is renewed at. Three periods inside the reclaim
 * window means two missed beats are tolerated before a reservation is judged an orphan.
 */
export const RESERVATION_HEARTBEAT_MS = 60_000

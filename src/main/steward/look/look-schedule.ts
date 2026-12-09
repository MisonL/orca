/**
 * When a look is due, and the identity of one day's slot (M5 §4.4): pure calendar arithmetic, kept
 * apart from the pass so the boundary cases — midnight, a slept-through day, both pauses — are read
 * without a ledger or a clock.
 */

/** A local calendar day begins at local midnight, not 24 hours after the last look. */
export function startOfLocalDay(now: number): number {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** `YYYY-MM-DD` in local time: the day a look spends. */
export function lookDayKeyOf(now: number): string {
  const date = new Date(now)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

/** The object key one project's day slot claims: dedupe and the origin claim both key on it. */
export function lookOriginKeyOf(projectId: string, now: number): string {
  return `look:${projectId}:${lookDayKeyOf(now)}`
}

export type LookDueFacts = {
  now: number
  /** The profile's master switch (`stewardLookAround.enabled`). */
  enabled: boolean
  /** The project's own auto-pause or the global pause — either one costs no slot. */
  paused: boolean
  /** The look's own pause, from the streak (§4.6). */
  pausedAt: number | null
  /** When the last day slot was spent; null before the first look. */
  lastLookAt: number | null
  /** Whether a look is still launching/running/recovering. */
  inFlight: boolean
}

/**
 * Due when the feature is on, nothing is paused, today's slot is unspent, and no look is already in
 * flight. A day the machine slept through is not made up (M5 §4.4): the check reads today only.
 */
export function lookDueOf(input: LookDueFacts): boolean {
  if (!input.enabled || input.paused || input.pausedAt !== null || input.inFlight) {
    return false
  }
  return input.lastLookAt === null || input.lastLookAt < startOfLocalDay(input.now)
}

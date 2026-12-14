/**
 * When a look is due, and the identity of one slot (M5 §4.4): pure calendar arithmetic, kept apart
 * from the pass so the boundary cases — midnight, a slept-through slot, both pauses — are read
 * without a ledger or a clock.
 *
 * A slot is either one local calendar day (`daily`, the default) or one of the four six-hour windows
 * a local day splits into (`hourly6`). Slot identity keys the day claim and the trigger dedupe, so
 * the two cadences must never collide: a daily slot keeps the bare `YYYY-MM-DD` it has always had,
 * and a six-hour slot appends its window's first hour (`YYYY-MM-DD-06`).
 */

export type LookCadence = 'daily' | 'hourly6'

/** Hours per six-hour window. */
const HOURLY6_WINDOW_HOURS = 6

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

/**
 * When the slot that holds `now` began. A six-hour window is measured from local midnight with whole
 * hours, so a DST shift moves a boundary by at most the shifted hour and never skips a window.
 */
export function lookSlotStartOf(now: number, cadence: LookCadence = 'daily'): number {
  const day = startOfLocalDay(now)
  if (cadence !== 'hourly6') {
    return day
  }
  const hoursIntoDay = Math.floor((now - day) / 3_600_000)
  return day + Math.floor(hoursIntoDay / HOURLY6_WINDOW_HOURS) * HOURLY6_WINDOW_HOURS * 3_600_000
}

/** The slot's own name: the day for `daily`, the day plus the window's first hour for `hourly6`. */
export function lookSlotKeyOf(now: number, cadence: LookCadence = 'daily'): string {
  const dayKey = lookDayKeyOf(now)
  if (cadence !== 'hourly6') {
    return dayKey
  }
  const windowHour = new Date(lookSlotStartOf(now, cadence)).getHours()
  return `${dayKey}-${String(windowHour).padStart(2, '0')}`
}

/** The object key one project's slot claims: dedupe and the origin claim both key on it. */
export function lookOriginKeyOf(
  projectId: string,
  now: number,
  cadence: LookCadence = 'daily'
): string {
  return `look:${projectId}:${lookSlotKeyOf(now, cadence)}`
}

export type LookDueFacts = {
  now: number
  /** The profile's master switch (`stewardLookAround.enabled`). */
  enabled: boolean
  /** One look a day, or one per six-hour window; absent reads as `daily`. */
  cadence?: LookCadence
  /** The project's own auto-pause or the global pause — either one costs no slot. */
  paused: boolean
  /** The look's own pause, from the streak (§4.6). */
  pausedAt: number | null
  /** When the last slot was spent; null before the first look. */
  lastLookAt: number | null
  /** Whether a look is still launching/running/recovering. */
  inFlight: boolean
}

/**
 * Due when the feature is on, nothing is paused, the current slot is unspent, and no look is already
 * in flight. A slot the machine slept through is not made up (M5 §4.4): the check reads the current
 * slot only.
 */
export function lookDueOf(input: LookDueFacts): boolean {
  if (!input.enabled || input.paused || input.pausedAt !== null || input.inFlight) {
    return false
  }
  const slotStart = lookSlotStartOf(input.now, input.cadence ?? 'daily')
  return input.lastLookAt === null || input.lastLookAt < slotStart
}

/**
 * The schedule dialect Steward accepts (M4 §5.4): cron (five fields), or a **restricted** RRULE —
 * `FREQ` (HOURLY/DAILY/WEEKLY), `BYHOUR`, `BYMINUTE`, `BYDAY`, and nothing else.
 *
 * The restriction is the whole point. The base implementation `parseRrule` reads the four keys it
 * wants and silently ignores every other one, so `FREQ=DAILY;COUNT=1` and `FREQ=DAILY;INTERVAL=2`
 * both succeed and mean "every day at 09:00" — a plan that runs far more often, and far longer,
 * than the person wrote. Steward refuses those inputs at creation instead of quietly downgrading
 * them, and says which key it did not understand.
 */

/** The only RRULE keys this dialect reads. Anything else is refused, never ignored. */
export const SCHEDULE_RRULE_KEYS: readonly string[] = ['FREQ', 'BYHOUR', 'BYMINUTE', 'BYDAY']

/** The parser family this build speaks; a stored schedule's `parserVersion` names it. */
export const SCHEDULE_PARSER_VERSION = 1

import type { ParsedCron } from '../../../shared/automation-schedule-parsing'
import { cronMatches } from '../../../shared/automation-cron-occurrence'
import { parseCronExpression } from '../../../shared/automation-schedule-parsing'

export type ScheduleDialect =
  | { kind: 'cron'; expression: string }
  | {
      kind: 'rrule'
      freq: 'HOURLY' | 'DAILY' | 'WEEKLY'
      byHour: number
      byMinute: number
      byDay: string[]
    }

export type DialectResult =
  | { ok: true; dialect: ScheduleDialect }
  | { ok: false; reason: 'unknown-key' | 'malformed' | 'unsupported'; detail: string }

/**
 * Read one schedule text in this dialect. Refuses — never downgrades:
 * - a key outside `SCHEDULE_RRULE_KEYS` (`COUNT`, `INTERVAL`, `UNTIL`, `BYSETPOS`, …); the detail
 *   names the key, because "your schedule was rejected" with no key is unactionable;
 * - a `FREQ` outside HOURLY/DAILY/WEEKLY;
 * - a cron expression the base parser cannot read (`61 * * * *`, a bad step).
 *
 * Range checks are the base parser's, but they are made **here, at creation**: accepting a cron
 * this build later cannot parse produces a schedule that never fires and never says why, which is
 * the same silent downgrade the key check exists to prevent.
 */
export function readScheduleDialect(text: string): DialectResult {
  const trimmed = text.trim()
  if (trimmed === '') {
    return { ok: false, reason: 'malformed', detail: 'the schedule is empty' }
  }
  if (!trimmed.includes('=')) {
    const fields = trimmed.split(/\s+/u)
    if (fields.length !== 5) {
      return { ok: false, reason: 'malformed', detail: 'a cron schedule needs five fields' }
    }
    // Parsed once, here, so a cron this build cannot read is refused at creation rather than by a
    // materialiser that answers "no occurrence" for ever.
    try {
      parseCronExpression(trimmed)
    } catch (error) {
      return { ok: false, reason: 'malformed', detail: String((error as Error).message) }
    }
    return { ok: true, dialect: { kind: 'cron', expression: trimmed } }
  }
  const parts = trimmed.split(';').filter((part) => part !== '')
  const keys = new Map<string, string>()
  for (const part of parts) {
    const index = part.indexOf('=')
    if (index <= 0) {
      return { ok: false, reason: 'malformed', detail: `"${part}" is not KEY=VALUE` }
    }
    const key = part.slice(0, index).trim().toUpperCase()
    if (!SCHEDULE_RRULE_KEYS.includes(key)) {
      return {
        ok: false,
        reason: 'unknown-key',
        detail: `"${key}" is not supported; only ${SCHEDULE_RRULE_KEYS.join(', ')} are read`
      }
    }
    if (keys.has(key)) {
      return { ok: false, reason: 'malformed', detail: `"${key}" appears twice` }
    }
    keys.set(key, part.slice(index + 1).trim())
  }
  const freq = keys.get('FREQ')?.toUpperCase() ?? undefined
  if (freq !== 'HOURLY' && freq !== 'DAILY' && freq !== 'WEEKLY') {
    return {
      ok: false,
      reason: freq === undefined ? 'malformed' : 'unsupported',
      detail: freq === undefined ? 'FREQ is required' : `FREQ=${freq} is not supported`
    }
  }
  const byHour = numberField(keys.get('BYHOUR'), 9, 23)
  const byMinute = numberField(keys.get('BYMINUTE'), 0, 59)
  if (byHour === null || byMinute === null) {
    return { ok: false, reason: 'malformed', detail: 'BYHOUR/BYMINUTE are out of range' }
  }
  const byDay = (keys.get('BYDAY') ?? '')
    .split(',')
    .map((day) => day.trim().toUpperCase())
    .filter(Boolean)
  if (freq === 'WEEKLY' && byDay.length === 0) {
    return { ok: false, reason: 'malformed', detail: 'WEEKLY needs BYDAY' }
  }
  // A day code `matches` cannot compare against would make the schedule fire on no day at all —
  // accepted, silent, and never running. Refused here for the same reason as an unknown key.
  const unknownDay = byDay.find((day) => !isDayCode(day))
  if (unknownDay !== undefined) {
    return {
      ok: false,
      reason: 'malformed',
      detail: `BYDAY=${unknownDay} is not a day code (${DAY_CODE.join(', ')})`
    }
  }
  return { ok: true, dialect: { kind: 'rrule', freq, byHour, byMinute, byDay } }
}

function numberField(raw: string | undefined, fallback: number, max: number): number | null {
  if (raw === undefined) {
    return fallback
  }
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 && value <= max ? value : null
}

/** One occurrence, and whether the dialect can be evaluated for it at all. */
export type OccurrenceWindow = { at: number; scheduleId: string }

/** How many days ahead a materialisation window rolls (design §5.4: 未来 30 天). */
export const MATERIALIZE_DAYS = 30

/**
 * The occurrences of one schedule between `from` (exclusive) and `from + 30 days` (inclusive),
 * ascending. Derived from the dialect alone — no clock is read here, so the caller decides "now".
 *
 * The walk is minute-by-minute over the window, which is 43 200 steps; that is bounded, needs no
 * calendar arithmetic, and matches the base parser's own local-time semantics (DST days are not
 * 24 hours).
 */
export function materializeOccurrences(
  scheduleId: string,
  dialect: ScheduleDialect,
  from: number
): OccurrenceWindow[] {
  const start = Math.floor(from / 60_000) * 60_000 + 60_000
  const end = start + MATERIALIZE_DAYS * 24 * 60 * 60_000
  const occurrences: OccurrenceWindow[] = []
  for (let at = start; at <= end; at += 60_000) {
    if (matches(dialect, at)) {
      occurrences.push({ at, scheduleId })
    }
  }
  return occurrences
}

/** Whether a dialect fires at this minute, in local time. */
function matches(dialect: ScheduleDialect, at: number): boolean {
  const date = new Date(at)
  if (dialect.kind === 'cron') {
    return cronMatches(cronOf(dialect.expression), at)
  }
  if (date.getMinutes() !== dialect.byMinute) {
    return false
  }
  if (dialect.freq === 'HOURLY') {
    return true
  }
  if (date.getHours() !== dialect.byHour) {
    return false
  }
  if (dialect.freq === 'DAILY') {
    return true
  }
  return dialect.byDay.includes(DAY_CODE[date.getDay()] ?? '')
}

const DAY_CODE = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const

/** Whether a BYDAY token names a weekday this dialect can match. */
function isDayCode(day: string): boolean {
  return (DAY_CODE as readonly string[]).includes(day)
}

/**
 * The parsed cron behind one expression. `readScheduleDialect` already refused anything the base
 * parser cannot read (§5.4: unknown keys are refused, never ignored), so a throw here is a bug in
 * this module rather than a bad input — but it is still answered as "never fires" rather than
 * crashing the materialiser.
 */
const cronCache = new Map<string, ParsedCron | null>()
function cronOf(expression: string): ParsedCron {
  const cached = cronCache.get(expression)
  if (cached !== undefined) {
    return cached ?? NEVER_CRON
  }
  try {
    const parsed = parseCronExpression(expression)
    cronCache.set(expression, parsed)
    return parsed
  } catch {
    cronCache.set(expression, null)
    return NEVER_CRON
  }
}

/** A rule that matches no minute: the answer for an expression that does not parse. */
const NEVER_CRON: ParsedCron = {
  kind: 'cron',
  minutes: new Set(),
  hours: new Set(),
  daysOfMonth: new Set(),
  months: new Set(),
  daysOfWeek: new Set(),
  dayOfMonthRestricted: false,
  dayOfWeekRestricted: false
}

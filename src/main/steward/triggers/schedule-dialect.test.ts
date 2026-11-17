/**
 * The schedule dialect (M4 §5.4): cron and a restricted RRULE, with unknown keys refused rather than
 * silently dropped, and a 30-day materialisation window that reads no clock of its own.
 */
import { describe, expect, it } from 'vitest'
import {
  MATERIALIZE_DAYS,
  SCHEDULE_RRULE_KEYS,
  materializeOccurrences,
  readScheduleDialect
} from './schedule-dialect'

describe('readScheduleDialect', () => {
  it('refuses COUNT, INTERVAL and any key outside the four this build reads', () => {
    // Mutation: accept unknown keys (the base parser's behaviour) → `FREQ=DAILY;COUNT=1` becomes an
    // endless daily schedule and `INTERVAL=2` becomes daily instead of every other day.
    for (const text of ['FREQ=DAILY;COUNT=1', 'FREQ=DAILY;INTERVAL=2', 'FREQ=DAILY;UNTIL=2026']) {
      const read = readScheduleDialect(text)
      expect(read).toMatchObject({ ok: false, reason: 'unknown-key' })
      if (!read.ok) {
        expect(read.detail).toContain(text.split(';')[1]?.split('=')[0])
      }
    }
    expect(SCHEDULE_RRULE_KEYS).toEqual(['FREQ', 'BYHOUR', 'BYMINUTE', 'BYDAY'])
  })

  it('accepts the four keys it reads', () => {
    expect(readScheduleDialect('freq=daily;byhour=9;byminute=30')).toEqual({
      ok: true,
      dialect: { kind: 'rrule', freq: 'DAILY', byHour: 9, byMinute: 30, byDay: [] }
    })
    expect(readScheduleDialect('FREQ=WEEKLY;BYDAY=MO,WE')).toMatchObject({
      ok: true,
      dialect: { freq: 'WEEKLY', byHour: 9, byMinute: 0, byDay: ['MO', 'WE'] }
    })
  })

  it('refuses an unsupported FREQ and a WEEKLY with no BYDAY', () => {
    expect(readScheduleDialect('FREQ=YEARLY')).toMatchObject({ ok: false, reason: 'unsupported' })
    expect(readScheduleDialect('FREQ=WEEKLY')).toMatchObject({ ok: false, reason: 'malformed' })
  })

  it('takes the monthly and quarterly forms as cron, since cron can express them', () => {
    expect(readScheduleDialect('0 9 1 * *')).toMatchObject({
      ok: true,
      dialect: { kind: 'cron', expression: '0 9 1 * *' }
    })
    expect(readScheduleDialect('0 9 1 1,4,7,10 *')).toMatchObject({ ok: true })
    // Mutation: require a `=` for everything (treat a bare word as a key) → this schedule is
    // reported as malformed and a person cannot create a monthly task at all.
    expect(readScheduleDialect('0 9 1 * *  *')).toMatchObject({ ok: false, reason: 'malformed' })
  })

  it('refuses a cron this build cannot parse, at creation', () => {
    // Mutation: accept any five-field text → the schedule materialises nothing, for ever, and never
    // says why (the same silent downgrade the unknown-key check exists to prevent).
    expect(readScheduleDialect('61 * * * *')).toMatchObject({ ok: false, reason: 'malformed' })
    expect(readScheduleDialect('0 9 * * 1-9')).toMatchObject({ ok: false, reason: 'malformed' })
    expect(readScheduleDialect('*/0 * * * *')).toMatchObject({ ok: false, reason: 'malformed' })
  })

  it('refuses a BYDAY token that is not a day code, and uppercases one that is', () => {
    // Mutation: keep the raw token → `matches` compares it against uppercase codes and the schedule
    // fires on no day at all, accepted and silent.
    expect(readScheduleDialect('FREQ=WEEKLY;BYDAY=mo,we')).toMatchObject({
      ok: true,
      dialect: { kind: 'rrule', freq: 'WEEKLY', byDay: ['MO', 'WE'] }
    })
    expect(readScheduleDialect('FREQ=WEEKLY;BYDAY=MONDAY')).toMatchObject({
      ok: false,
      reason: 'malformed'
    })
    expect(readScheduleDialect('FREQ=WEEKLY;BYDAY=MO,1')).toMatchObject({
      ok: false,
      reason: 'malformed'
    })
  })
})

describe('materializeOccurrences', () => {
  const local = (y: number, m: number, d: number, h: number, min: number) =>
    new Date(y, m - 1, d, h, min, 0, 0).getTime()

  it('rolls a daily schedule into 30 days at the stated hour', () => {
    const from = local(2026, 11, 17, 8, 0)
    const made = materializeOccurrences(
      'morning',
      { kind: 'rrule', freq: 'DAILY', byHour: 9, byMinute: 0, byDay: [] },
      from
    )
    // Mutation: materialise the next 24h instead of 30 days → only one occurrence, and the
    // "upgrade keeps materialised occurrences" contract has nothing to keep.
    expect(made).toHaveLength(MATERIALIZE_DAYS)
    expect(made[0]?.at).toBe(local(2026, 11, 17, 9, 0))
    expect(made.at(-1)?.at).toBe(local(2026, 12, 16, 9, 0))
  })

  it('materialises a monthly cron as one occurrence in the window', () => {
    const from = local(2026, 11, 17, 0, 0)
    const made = materializeOccurrences('monthly', { kind: 'cron', expression: '0 9 1 * *' }, from)
    // Mutation: never match cron (the stub that answers `false`) → a monthly schedule never fires,
    // which is exactly the "silently stopped" outcome §5.4 rules out.
    expect(made.map((o) => o.at)).toEqual([local(2026, 12, 1, 9, 0)])
  })

  it('materialises the quarterly form as cron, not as nothing', () => {
    // Quarter start minus a week: the 30-day window then holds exactly one quarterly occurrence.
    const from = local(2026, 12, 25, 0, 0)
    const made = materializeOccurrences('q', { kind: 'cron', expression: '0 9 1 1,4,7,10 *' }, from)
    expect(made.map((o) => o.at)).toEqual([local(2027, 1, 1, 9, 0)])
  })

  it('a weekly schedule fires only on its days', () => {
    const from = local(2026, 11, 17, 0, 0) // Tuesday
    const made = materializeOccurrences(
      'w',
      { kind: 'rrule', freq: 'WEEKLY', byHour: 9, byMinute: 0, byDay: ['MO', 'WE'] },
      from
    )
    const days = made.map((o) => new Date(o.at).getDay())
    expect(new Set(days)).toEqual(new Set([1, 3]))
    expect(made[0]?.at).toBe(local(2026, 11, 18, 9, 0))
  })

  it('does not repeat a minute that has already fired', () => {
    const from = local(2026, 11, 17, 9, 0)
    const made = materializeOccurrences(
      'd',
      { kind: 'rrule', freq: 'DAILY', byHour: 9, byMinute: 0, byDay: [] },
      from
    )
    // Mutation: include `from` itself → a restart at 09:00 re-materialises today's occurrence, which
    // is already in the table (UNIQUE) or already ran.
    expect(made[0]?.at).toBe(local(2026, 11, 18, 9, 0))
  })
})

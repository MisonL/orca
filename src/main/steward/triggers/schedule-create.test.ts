/**
 * Creating a schedule (M4 §5.4, C-M4-3): the two refusals the design asks for, and the row that a
 * pass can pick up on the very next minute.
 */
import { describe, expect, it } from 'vitest'
import { makeStore } from '../ledger/store-router-fixtures.test-support'
import { createSchedule } from './schedule-create'

const base = {
  projectId: 'p1',
  text: '把昨天的 CI 失败整理成一份清单',
  acceptance: '产出一份文件，列出每个失败作业与失败原因',
  now: new Date(2026, 10, 19, 12, 0, 0).getTime()
}

describe('createSchedule', () => {
  it('refuses COUNT, INTERVAL and any key outside the four the dialect reads', () => {
    const store = makeStore()
    // Mutation: accept unknown keys (the base parser's behaviour) → `FREQ=DAILY;COUNT=1` becomes an
    // endless daily schedule, and nothing ever says so.
    for (const rrule of ['FREQ=DAILY;COUNT=1', 'FREQ=DAILY;INTERVAL=2']) {
      const result = createSchedule({ ...base, store, rrule })
      expect(result).toMatchObject({ ok: false, reason: 'unreadable-schedule' })
      if (!result.ok) {
        expect(result.detail).toContain(rrule.split(';')[1]?.split('=')[0] ?? '')
      }
    }
    expect(store.listSchedules()).toEqual([])
  })

  it('takes the monthly and quarterly forms as cron', () => {
    const store = makeStore()
    const monthly = createSchedule({ ...base, store, rrule: '0 9 1 * *' })
    const quarterly = createSchedule({ ...base, store, rrule: '0 9 1 1,4,7,10 *' })
    // Mutation: route everything through the RRULE reader → both are refused as malformed and a
    // person cannot create a monthly task at all.
    expect(monthly.ok).toBe(true)
    expect(quarterly.ok).toBe(true)
    expect(store.listSchedules()).toHaveLength(2)
  })

  it('refuses a schedule with nothing to do or nothing to check', () => {
    const store = makeStore()
    // C-M4-3: a timer whose task or acceptance cannot be stated is the "second inbox" the design
    // refuses. Mutation: accept an empty acceptance → every occurrence asks a person what "done" means.
    expect(createSchedule({ ...base, store, rrule: 'FREQ=DAILY', text: '  ' })).toMatchObject({
      ok: false,
      reason: 'no-acceptance'
    })
    expect(createSchedule({ ...base, store, rrule: 'FREQ=DAILY', acceptance: '' })).toMatchObject({
      ok: false,
      reason: 'no-acceptance'
    })
    expect(store.listSchedules()).toEqual([])
  })

  it('materialises the first 30 days so the schedule has a future the moment it exists', () => {
    const store = makeStore()
    const result = createSchedule({ ...base, store, rrule: 'FREQ=DAILY;BYHOUR=9' })
    if (!result.ok) {
      throw new Error('a readable daily schedule must be created')
    }
    const { schedule } = result
    const written = store.listOccurrences(schedule.id)
    expect(written.length).toBeGreaterThan(25)
    expect(schedule.nextAt).toBe(written[0]?.at)
    expect(schedule.materializedUntil).toBe(written.at(-1)?.at)
    // Mutation: write the row and leave materialising to the next pass → a schedule created between
    // passes shows no future, and the first thing a person sees is a timer with nothing ahead of it.
    expect(written.every((occurrence) => occurrence.at > base.now)).toBe(true)
  })
})

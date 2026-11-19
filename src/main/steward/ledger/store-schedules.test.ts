/**
 * Schedules as rows (M4 §5.4): the store writes them, reads them back with their defaults, and the
 * person's answer to a semantics change lands on the row that the next roll reads.
 */
import { describe, expect, it } from 'vitest'
import { makeStore } from './store-router-fixtures.test-support'
import type { StewardScheduleStore } from './store-schedules'

const insert = (
  s: StewardScheduleStore,
  overrides: Partial<Parameters<StewardScheduleStore['insertSchedule']>[0]> = {}
) =>
  s.insertSchedule({
    projectId: 'p1',
    rrule: 'FREQ=DAILY;BYHOUR=9',
    text: '早报',
    parserVersion: 1,
    nextAt: 1_000,
    materializedUntil: 2_000,
    createdAt: 10,
    ...overrides
  })

describe('insertSchedule', () => {
  it('writes a schedule enabled, unanswered, and with the window it was given', () => {
    const s = makeStore()
    const schedule = insert(s)
    expect(schedule).toMatchObject({
      projectId: 'p1',
      rrule: 'FREQ=DAILY;BYHOUR=9',
      text: '早报',
      parserVersion: 1,
      enabled: true,
      nextAt: 1_000,
      materializedUntil: 2_000,
      semanticsPinned: null,
      createdAt: 10
    })
    expect(s.getSchedule(schedule.id)).toEqual(schedule)
  })

  it('answers null for a schedule the ledger does not hold', () => {
    const s = makeStore()
    expect(s.getSchedule('nope')).toBeNull()
  })

  it('lists one project’s schedules apart from another’s, oldest first', () => {
    const s = makeStore()
    const later = insert(s, { createdAt: 20 })
    const earlier = insert(s, { createdAt: 5, projectId: 'p2', text: '0 9 1 * *' })
    // Mutation: drop the project filter → p1's list carries p2's schedule and a person sees another
    // project's timer in theirs.
    expect(s.listSchedules('p1').map((each) => each.id)).toEqual([later.id])
    expect(s.listSchedules('p2').map((each) => each.id)).toEqual([earlier.id])
    expect(s.listSchedules().map((each) => each.createdAt)).toEqual([5, 20])
  })
})

describe('a schedule a person turns off', () => {
  it('stops being listed as enabled, and keeps everything else', () => {
    const s = makeStore()
    const schedule = insert(s)
    s.setScheduleEnabled(schedule.id, false)
    // Mutation: write the boolean without the enabling check → `enabled` reads true for `0`.
    expect(s.getSchedule(schedule.id)).toMatchObject({ enabled: false, nextAt: 1_000 })
  })
})

describe('answering a semantics change', () => {
  it('records the answer and the parser version it was given against', () => {
    const s = makeStore()
    const schedule = insert(s, { parserVersion: 1 })
    // The answer is what a later roll reads to decide whether it may keep materialising (design §5.4).
    // Mutation: write only `semanticsPinned` → the stored parser version still says 1, and the next
    // upgrade would ask the same question again.
    s.answerScheduleSemantics(schedule.id, 'current', 2)
    expect(s.getSchedule(schedule.id)).toMatchObject({
      semanticsPinned: 'current',
      parserVersion: 2
    })
  })
})

describe('advanceScheduleWindow', () => {
  it('moves the frontier, and refuses a schedule the ledger does not hold', () => {
    const s = makeStore()
    const schedule = insert(s)
    s.advanceScheduleWindow(schedule.id, { nextAt: 5_000, materializedUntil: 9_000 })
    expect(s.getSchedule(schedule.id)).toMatchObject({ nextAt: 5_000, materializedUntil: 9_000 })
    // Mutation: ignore `changes === 0` → a roll onto a deleted schedule reports success and the timer
    // silently stops with no record of why.
    expect(() =>
      s.advanceScheduleWindow('gone', { nextAt: null, materializedUntil: null })
    ).toThrow('has no schedule')
  })
})

/**
 * Materialised occurrences (M4 §5.4): rolling twice writes nothing new, a due occurrence is the
 * oldest pending one, and a person's answer to "old times or new" is recorded on the rows.
 */
import { describe, expect, it } from 'vitest'
import { makeStore } from './store-router-fixtures.test-support'

const window = (scheduleId: string, ats: number[]) => ats.map((at) => ({ scheduleId, at }))

describe('rollOccurrences', () => {
  it('writes a window once, and a second roll of the same window writes nothing', () => {
    const s = makeStore()
    const first = s.rollOccurrences('p1', window('s1', [1000, 2000, 3000]))
    // Mutation: INSERT without ON CONFLICT → a restart re-rolling the window throws on the first
    // row, and the schedule never materialises after the first boot.
    const again = s.rollOccurrences('p1', window('s1', [2000, 3000, 4000]))
    expect(first).toEqual({ inserted: 3, lastAt: 3000 })
    expect(again).toEqual({ inserted: 1, lastAt: 4000 })
    expect(s.listOccurrences('s1').map((o) => o.at)).toEqual([1000, 2000, 3000, 4000])
  })

  it('keeps schedules apart', () => {
    const s = makeStore()
    s.rollOccurrences('p1', window('s1', [1000]))
    s.rollOccurrences('p1', window('s2', [1000]))
    expect(s.listOccurrences('s1')).toHaveLength(1)
    expect(s.listOccurrences('s2')).toHaveLength(1)
  })

  it('writes every occurrence pending, so nothing fires before anyone answers', () => {
    const s = makeStore()
    s.rollOccurrences('p1', window('s1', [1000]))
    expect(s.listOccurrences('s1')[0]?.state).toBe('pending')
  })
})

describe('dueOccurrence', () => {
  it('answers the oldest occurrence at or before now, and nothing for the future', () => {
    const s = makeStore()
    s.rollOccurrences('p1', window('s1', [1000, 2000, 3000]))
    expect(s.dueOccurrence('s1', 1500)?.at).toBe(1000)
    expect(s.dueOccurrence('s1', 999)).toBeNull()
  })

  it('still fires an occurrence a person has answered about', () => {
    const s = makeStore()
    s.rollOccurrences('p1', window('s1', [1000]))
    s.markOccurrencesPinned('s1')
    // §5.4: 已物化的照常触发 — answering "keep old times" (or "use new") is a statement about which
    // reading produced the instant, never about whether the timer runs. Mutation: filter the due
    // check on `pending` → both answers silently stop the schedule forever.
    expect(s.dueOccurrence('s1', 5000)?.at).toBe(1000)
  })

  it('answers null for an occurrence that has already fired', () => {
    const s = makeStore()
    s.rollOccurrences('p1', window('s1', [1000]))
    s.takeDueOccurrence('s1', 1500)
    // Mutation: read `fired` rows as due again → the scheduler fires the same minute every tick.
    expect(s.dueOccurrence('s1', 5000)).toBeNull()
  })
})

describe('takeDueOccurrence', () => {
  it('hands one due instant to exactly one caller', () => {
    const s = makeStore()
    s.rollOccurrences('p1', window('s1', [1000, 2000]))
    expect(s.takeDueOccurrence('s1', 1500)?.at).toBe(1000)
    // The first instant is consumed. Mutation: read without marking (`dueOccurrence` only) → the
    // second call answers 1000 again, and the scheduler fires the same minute twice.
    expect(s.takeDueOccurrence('s1', 1500)).toBeNull()
    expect(s.takeDueOccurrence('s1', 2500)?.at).toBe(2000)
    expect(s.takeDueOccurrence('s1', 2500)).toBeNull()
  })
})

describe('a person’s answer about changed semantics', () => {
  it('marking current settles every pending occurrence and is idempotent', () => {
    const s = makeStore()
    s.rollOccurrences('p1', window('s1', [1000, 2000]))
    expect(s.markOccurrencesCurrent('s1')).toBe(2)
    expect(s.markOccurrencesCurrent('s1')).toBe(0)
    expect(s.listOccurrences('s1').map((o) => o.state)).toEqual(['current', 'current'])
  })

  it('marking pinned does not change instants, only the answer', () => {
    const s = makeStore()
    s.rollOccurrences('p1', window('s1', [1000, 2000]))
    s.markOccurrencesPinned('s1')
    // Mutation: re-materialise on "keep old times" → the instants move, the one thing §5.4 says a
    // person's answer must preserve.
    expect(s.listOccurrences('s1').map((o) => o.at)).toEqual([1000, 2000])
    expect(s.listOccurrences('s1').map((o) => o.state)).toEqual(['pinned', 'pinned'])
  })
})

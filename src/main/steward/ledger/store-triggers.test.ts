/**
 * The triggers table (M4 §5.1, C-M4-1): every external event is recorded, repeats are not, and a
 * skipped event keeps the reason it was skipped.
 */
import { describe, expect, it } from 'vitest'
import { makeStore } from './store-router-fixtures.test-support'

const base = {
  projectId: 'p1',
  source: 'github',
  externalId: 'gh:github.com:acme/app:issue:12:2026-11-17',
  originKey: 'gh:github.com:acme/app:issue:12',
  summary: 'CI is red on main'
}

describe('recordTrigger', () => {
  it('writes one row per event and answers the one already there on a repeat', () => {
    const s = makeStore()
    const first = s.recordTrigger({ ...base, id: 't-a', state: { kind: 'accepted' }, at: 1000 })
    // Mutation: INSERT without the ON CONFLICT clause → a replayed delivery throws, and the poller
    // that raced its twin crashes instead of learning the row is already there.
    const again = s.recordTrigger({ ...base, id: 't-b', state: { kind: 'accepted' }, at: 2000 })
    expect(first).toEqual({ recorded: true, id: 't-a' })
    expect(again).toEqual({ recorded: false, id: 't-a', state: 'accepted' })
    expect(s.listTriggersByOrigin('p1', base.originKey)).toHaveLength(1)
    // The first delivery's time is kept: the row describes when the event arrived, not the repeat.
    expect(s.getTrigger(base.externalId)?.at).toBe(1000)
  })

  it('keeps the reason a skipped event was skipped (C-M4-1)', () => {
    const s = makeStore()
    s.recordTrigger({
      ...base,
      id: 't-skip',
      state: { kind: 'skipped', reason: 'not-authorized' },
      at: 1
    })
    // Mutation: drop skipReason from the row → "what arrived last night and why nothing ran" is lost.
    expect(s.getTrigger(base.externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'not-authorized'
    })
  })

  it('a skipped event is not silently replaced by a later accepted one', () => {
    const s = makeStore()
    s.recordTrigger({
      ...base,
      id: 't-1',
      state: { kind: 'skipped', reason: 'prerequisite-missing' },
      at: 1
    })
    s.recordTrigger({ ...base, id: 't-2', state: { kind: 'accepted' }, at: 2 })
    expect(s.getTrigger(base.externalId)).toMatchObject({
      id: 't-1',
      state: 'skipped',
      skipReason: 'prerequisite-missing'
    })
  })

  it('lists one object’s events oldest first, and only that object’s', () => {
    const s = makeStore()
    s.recordTrigger({
      ...base,
      id: 'b',
      externalId: `${base.originKey}:later`,
      state: { kind: 'accepted' },
      at: 2
    })
    s.recordTrigger({
      ...base,
      id: 'a',
      externalId: `${base.originKey}:earlier`,
      state: { kind: 'accepted' },
      at: 1
    })
    s.recordTrigger({
      ...base,
      id: 'other',
      externalId: 'gh:github.com:acme/app:issue:13:1',
      originKey: 'gh:github.com:acme/app:issue:13',
      state: { kind: 'accepted' },
      at: 1
    })
    // Mutation: filter by project only → one issue's events list every issue's, and "merged into"
    // names the wrong task.
    expect(s.listTriggersByOrigin('p1', base.originKey).map((row) => row.id)).toEqual(['a', 'b'])
  })

  it('records a merged event as merged', () => {
    const s = makeStore()
    s.recordTrigger({ ...base, id: 'm', state: { kind: 'merged', into: 'task-42' }, at: 1 })
    expect(s.getTrigger(base.externalId)).toMatchObject({ state: 'merged', skipReason: null })
  })
})

describe('expireStaleDeliveries', () => {
  it("expires only the named source's pending rows older than the cutoff", () => {
    const s = makeStore()
    s.recordTrigger({
      ...base,
      id: 'look-old',
      source: 'look-around',
      externalId: 'look:p1:2026-12-08',
      originKey: 'look:p1:2026-12-08',
      state: { kind: 'delivery-pending' },
      at: 100
    })
    s.recordTrigger({
      ...base,
      id: 'look-today',
      source: 'look-around',
      externalId: 'look:p1:2026-12-09',
      originKey: 'look:p1:2026-12-09',
      state: { kind: 'delivery-pending' },
      at: 900
    })
    s.recordTrigger({
      ...base,
      id: 'im-old',
      source: 'im',
      externalId: 'im:old',
      originKey: 'im:old',
      state: { kind: 'delivery-pending' },
      at: 100
    })
    // A delivered look row older than the cutoff: only pending rows may be rewritten.
    s.recordTrigger({
      ...base,
      id: 'look-delivered',
      source: 'look-around',
      externalId: 'look:p1:2026-12-07',
      originKey: 'look:p1:2026-12-07',
      state: { kind: 'accepted' },
      at: 100
    })
    // Mutation: drop the state predicate → the delivered row (:100) is rewritten as skipped and the
    // audit says the router never took an event it took. Mutation: drop the source predicate → IM's
    // recovery sweep loses its pending rows to the look pass.
    expect(s.expireStaleDeliveries('look-around', 500)).toBe(1)
    expect(s.getTrigger('look:p1:2026-12-07')?.state).toBe('accepted')
    expect(s.getTrigger('look:p1:2026-12-08')).toMatchObject({
      state: 'skipped',
      skipReason: 'expired'
    })
    expect(s.getTrigger('look:p1:2026-12-09')?.state).toBe('delivery-pending')
    expect(s.getTrigger('im:old')?.state).toBe('delivery-pending')
  })
})

/**
 * The schedule adapter (M4 §5.4). Each case names the mutation that reddens it.
 *
 * Expectations about *times* are computed from the calendar, not from `materializeOccurrences`: a
 * test that asked the implementation what it was about to write would pass whatever it wrote.
 */
import { describe, expect, it, vi } from 'vitest'
import { addStewardChangeListener } from '../ledger/change-notifier'
import { makeStore, type Store } from '../ledger/store-router-fixtures.test-support'
import { SCHEDULE_PARSER_VERSION } from './schedule-dialect'
import {
  runSchedulePass,
  type SchedulePassSummary,
  type ScheduleReaderMap
} from './schedule-adapter'
import type { AvailablePrerequisites } from './trigger-model'
import type { RouterTrigger } from '../../../shared/steward-m3-types'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/** 09:00 local on the day containing `at`, which is what `FREQ=DAILY;BYHOUR=9` promises. */
function nineAmOn(at: number): number {
  const date = new Date(at)
  date.setHours(9, 0, 0, 0)
  return date.getTime()
}

const ALL_CAPABILITIES: AvailablePrerequisites = {
  known: true,
  available: new Set([
    'watchdog',
    'verify-bridge',
    'lease-fencing',
    'remote-scope',
    'per-task-worktree',
    'update-continuity'
  ])
}

function harness(
  store: Store,
  capabilities: AvailablePrerequisites = ALL_CAPABILITIES,
  extra: Partial<Parameters<typeof runSchedulePass>[0]> = {}
) {
  const submitted: RouterTrigger[] = []
  return {
    submitted,
    pass: (now: number): SchedulePassSummary =>
      runSchedulePass(
        {
          store,
          capabilities: () => capabilities,
          submit: (trigger) => submitted.push(trigger),
          now: () => now,
          ...extra
        },
        now
      )
  }
}

/** A daily-0900 schedule whose window is empty: the pass is the only thing that fills it. */
function seedSchedule(
  store: Store,
  overrides: Partial<Parameters<Store['insertSchedule']>[0]> = {}
) {
  return store.insertSchedule({
    projectId: 'p1',
    rrule: 'FREQ=DAILY;BYHOUR=9',
    text: '早报',
    parserVersion: SCHEDULE_PARSER_VERSION,
    nextAt: null,
    materializedUntil: null,
    createdAt: 1,
    ...overrides
  })
}

describe('rolling the window', () => {
  it('writes the days ahead once, at the hour the text names', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const { pass } = harness(store)
    const now = new Date(2026, 10, 19, 12, 0, 0).getTime()

    const summary = pass(now)

    expect(summary.rolled).toEqual([schedule.id])
    const written = store.listOccurrences(schedule.id)
    expect(written.length).toBeGreaterThan(25)
    for (const occurrence of written) {
      expect(new Date(occurrence.at).getHours()).toBe(9)
      expect(new Date(occurrence.at).getMinutes()).toBe(0)
      expect(occurrence.at).toBeGreaterThan(now)
      expect(occurrence.at).toBeLessThanOrEqual(now + 30 * DAY)
    }
    // Mutation: roll from `now` every pass instead of from the stored frontier → the second pass
    // rewrites the same window and `inserted` is only saved by the UNIQUE index, so the frontier
    // never moves and a later pass still asks for the same days.
    const again = pass(now)
    expect(again.rolled).toEqual([])
    expect(store.getSchedule(schedule.id)?.materializedUntil).toBe(written.at(-1)?.at)
  })

  it('fires nothing for instants that have not arrived', () => {
    const store = makeStore()
    seedSchedule(store)
    const { pass, submitted } = harness(store)
    expect(pass(new Date(2026, 10, 19, 12, 0, 0).getTime()).fired).toEqual([])
    expect(submitted).toEqual([])
  })
})

describe('firing what is due', () => {
  it('hands one due instant to the router as an external trigger, and records it', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime()
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    const { pass, submitted } = harness(store)

    const summary = pass(at + 60_000)

    expect(summary.fired).toEqual([`${schedule.id}:${String(at)}`])
    expect(submitted).toHaveLength(1)
    const trigger = submitted[0]
    expect(trigger).toMatchObject({
      kind: 'external',
      projectId: 'p1',
      source: 'schedule',
      plannedAt: at,
      originKey: `sched:${schedule.id}`
    })
    // Mutation: dispatch without recording the trigger row → "what did last night's timer do" has no
    // answer, which is the one thing C-M4-1 requires the table for.
    expect(store.listTriggersByOrigin('p1', `sched:${schedule.id}`)).toHaveLength(1)
  })

  it('offers each dispatched instant to the host notice hook', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime()
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    const notifyFired = vi.fn()
    const { pass } = harness(store, ALL_CAPABILITIES, { notifyFired })
    pass(at + 60_000)
    expect(notifyFired).toHaveBeenCalledWith({
      projectId: 'p1',
      externalId: `sched:${schedule.id}:${String(at)}`,
      text: '早报',
      at
    })
  })

  it('keeps firing when the notice hook throws or rejects', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime()
    store.rollOccurrences('p1', [
      { scheduleId: schedule.id, at },
      { scheduleId: schedule.id, at: at + 60_000 }
    ])
    const notifyFired = vi.fn(() => {
      throw new Error('notice hook failed')
    })
    const { pass, submitted } = harness(store, ALL_CAPABILITIES, { notifyFired })
    pass(at + 120_000)
    expect(submitted).toHaveLength(2)
    expect(notifyFired).toHaveBeenCalledTimes(2)
  })

  it('does not offer a refused instant as a notice', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime()
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    const notifyFired = vi.fn()
    const { pass } = harness(store, { known: true, available: new Set() }, { notifyFired })
    pass(at + 60_000)
    expect(notifyFired).not.toHaveBeenCalled()
  })

  it('fires each instant once, however often the pass runs', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime()
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    const { pass, submitted } = harness(store)

    pass(at + 60_000)
    // Mutation: read `dueOccurrence` and never mark it → every minute after the instant fires it
    // again, and one 09:00 becomes an unbounded number of tasks.
    pass(at + 120_000)

    expect(submitted).toHaveLength(1)
  })

  it('still fires an instant a person has answered "keep the old times" about', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime()
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    store.markOccurrencesPinned(schedule.id)
    const { pass, submitted } = harness(store)
    // §5.4 已物化的照常触发: an answer about which reading produced the instant is not an answer about
    // whether it happens.
    pass(at + 60_000)
    expect(submitted).toHaveLength(1)
  })
})

describe('the admission gate', () => {
  it('announces the card it writes on the change feed', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = nineAmOn(Date.now())
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    const { pass } = harness(store, { known: false })
    const heard: [string, string | undefined][] = []
    const stop = addStewardChangeListener((scope, projectId) => {
      heard.push([scope, projectId])
    })
    try {
      pass(at + 60_000)
    } finally {
      stop()
    }
    // Mutation: write the "why it did not dispatch" card without announcing → a schedule that
    // refuses every instant tells nobody why until an unrelated ledger change happens by.
    expect(heard).toContainEqual(['decision', 'p1'])
  })

  it('records the instant and dispatches nothing when a capability is missing', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = nineAmOn(Date.now())
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    const { pass, submitted } = harness(store, { known: false })

    const summary = pass(at + 60_000)

    // C-M4-21: 缺任何一项则只入表、不派发。Mutation: dispatch anyway → external work runs on a build
    // whose guarantees nobody checked.
    expect(summary.fired).toEqual([`${schedule.id}:${String(at)}`])
    expect(summary.blocked).toEqual([schedule.id])
    expect(submitted).toEqual([])
    const rows = store.listTriggersByOrigin('p1', `sched:${schedule.id}`)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ state: 'skipped', skipReason: 'prerequisite-missing' })
  })

  it('says why once, not once per refused instant', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const base = nineAmOn(Date.now())
    store.rollOccurrences('p1', [
      { scheduleId: schedule.id, at: base },
      { scheduleId: schedule.id, at: base + DAY }
    ])
    const { pass } = harness(store, { known: false })

    pass(base + DAY + 60_000)

    const cards = store
      .listProjectEvents('p1')
      .filter((event) => event.dedupeKey === `schedule-blocked:${schedule.id}`)
    // Mutation: write the card with `appendProjectEvent` instead of `appendProjectEventOnce` → the
    // project's history fills with one copy per refused instant.
    expect(cards).toHaveLength(1)
  })
})

describe('a schedule whose parser version is not this build’s', () => {
  it('asks, stops rolling, and still fires what is already written', () => {
    const store = makeStore()
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime()
    // Version 0: a reading no reader in this build carries, with no answer recorded. The stored
    // instant is an hour away from where today's reading puts this text — that difference is what
    // must be asked about rather than silently overwritten.
    const schedule = seedSchedule(store, { parserVersion: 0, materializedUntil: null })
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at: at + HOUR }])
    const { pass, submitted } = harness(store)

    const summary = pass(at + HOUR + 60_000)

    expect(summary.asked).toEqual([schedule.id])
    expect(summary.rolled).toEqual([])
    // Mutation: roll anyway with today's reader → times a person relied on move underneath them,
    // which is the entire reason occurrences are materialised.
    expect(store.listOccurrences(schedule.id)).toHaveLength(1)
    expect(submitted).toHaveLength(1)
  })

  it('adopts today’s reading for a row that has no materialised future at all', () => {
    const store = makeStore()
    // A row an older build created without materialising anything: there is no stored instant for a
    // reading to disagree with, so asking would be a question about times nobody ever saw.
    const schedule = seedSchedule(store, { parserVersion: 0 })
    const { pass } = harness(store)

    const summary = pass(new Date(2026, 10, 19, 12, 0, 0).getTime())

    // Mutation: treat "no occurrences" as "everything fired" → the row neither rolls nor fires nor
    // asks, and a schedule with no future sits in the list doing nothing for ever.
    expect(summary.asked).toEqual([])
    expect(store.getSchedule(schedule.id)?.parserVersion).toBe(SCHEDULE_PARSER_VERSION)
    expect(summary.rolled).toEqual([schedule.id])
  })

  it('adopts a new version silently when the reading produces the same instants', () => {
    const store = makeStore()
    const schedule = seedSchedule(store, { parserVersion: 0 })
    const now = new Date(2026, 10, 19, 12, 0, 0).getTime()
    const nineAm = nineAmOn(now + DAY)
    // One future instant, exactly where today's reading would put it: there is nothing to answer.
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at: nineAm }])
    const { pass } = harness(store)

    const summary = pass(now)

    // Mutation: always ask when the versions differ → a person is asked a question whose two answers
    // are the same times.
    expect(summary.asked).toEqual([])
    expect(store.getSchedule(schedule.id)?.parserVersion).toBe(SCHEDULE_PARSER_VERSION)
    expect(summary.rolled).toEqual([schedule.id])
  })

  it('keeps rolling nothing for a pin to a reader this build no longer carries', () => {
    const store = makeStore()
    const schedule = seedSchedule(store, { parserVersion: 0 })
    store.answerScheduleSemantics(schedule.id, 'pinned', 0)
    const { pass, submitted } = harness(store)

    const summary = pass(new Date(2026, 10, 19, 12, 0, 0).getTime())

    // Mutation: fall back to today's reader for a pin → "keep the old times" silently becomes "use
    // the new times", the one thing the pin exists to prevent.
    expect(summary.rolled).toEqual([])
    expect(store.listOccurrences(schedule.id)).toEqual([])
    // A pin is an answer: it asks nothing new.
    expect(summary.asked).toEqual([])
    expect(submitted).toEqual([])
  })

  it('rolls with today’s reader once a person accepts the new semantics', () => {
    const store = makeStore()
    const schedule = seedSchedule(store, { parserVersion: 0 })
    store.answerScheduleSemantics(schedule.id, 'current', SCHEDULE_PARSER_VERSION)
    const { pass } = harness(store)
    const summary = pass(new Date(2026, 10, 19, 12, 0, 0).getTime())
    expect(summary.rolled).toEqual([schedule.id])
  })

  it('keeps rolling a pin whose frozen reader this build carries', () => {
    const store = makeStore()
    const schedule = seedSchedule(store, { parserVersion: 2 })
    store.answerScheduleSemantics(schedule.id, 'pinned', 2)
    const submitted: RouterTrigger[] = []
    const frozen: ScheduleReaderMap = new Map([
      [2, () => ({ kind: 'cron', expression: '0 6 * * *' })]
    ])
    const pass = (now: number) =>
      runSchedulePass(
        {
          store,
          capabilities: () => ALL_CAPABILITIES,
          submit: (trigger) => submitted.push(trigger),
          now: () => now,
          readers: frozen
        },
        now
      )

    pass(new Date(2026, 10, 19, 12, 0, 0).getTime())

    // Mutation: ignore the frozen reader for a pin and use today's → "keep the old times" silently
    // becomes "use the new times". The frozen reader says 06:00, today's says 09:00, so the hour of
    // every written instant is what tells the two apart.
    const written = store.listOccurrences(schedule.id)
    expect(written.length).toBeGreaterThan(25)
    expect(written.every((occurrence) => new Date(occurrence.at).getHours() === 6)).toBe(true)
    expect(submitted).toEqual([])
  })

  it('says the schedule is used up once its last instant has fired unanswered', () => {
    const store = makeStore()
    const schedule = seedSchedule(store, { parserVersion: 0 })
    // An hour off where today's reading puts it: this is what makes the pass ask instead of adopting,
    // and reading "used up" needs the pass to be in the no-reader state.
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime() + HOUR
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    const { pass, submitted } = harness(store)

    const first = pass(at + 60_000)
    // §5.4 无人回答：已物化的照常触发，最后一条触发后出「该计划已用完」卡并停. Mutation: stop silently
    // (drop the exhausted card) → the timer disappears with nothing said, the third bad ending.
    expect(first.fired).toEqual([`${schedule.id}:${String(at)}`])
    expect(submitted).toHaveLength(1)
    expect(first.exhausted).toEqual([schedule.id])
    const cards = () =>
      store
        .listProjectEvents('p1')
        .filter((event) => event.dedupeKey === `schedule-exhausted:${schedule.id}`)
    expect(cards()).toHaveLength(1)

    // Mutation: write the card with `appendProjectEvent` → one copy per minute for ever.
    const second = pass(at + 120_000)
    expect(second.fired).toEqual([])
    expect(second.exhausted).toEqual([schedule.id])
    expect(cards()).toHaveLength(1)
  })

  it('does not call a paused schedule used up while instants are still ahead', () => {
    const store = makeStore()
    const schedule = seedSchedule(store, { parserVersion: 0 })
    const at = new Date(2026, 10, 22, 9, 0, 0).getTime() + HOUR
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    const { pass } = harness(store)

    const summary = pass(new Date(2026, 10, 19, 12, 0, 0).getTime())

    // Mutation: report exhausted whenever rolling is blocked → a person is told a timer with three
    // days of future left has run out, and the real end is never announced.
    expect(summary.asked).toEqual([schedule.id])
    expect(summary.exhausted).toEqual([])
    expect(
      store.listProjectEvents('p1').filter((event) => event.kind === 'decision-pending')
    ).toHaveLength(1)
  })
})

describe('a schedule a person turned off', () => {
  it('neither rolls nor fires', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime()
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    store.setScheduleEnabled(schedule.id, false)
    const { pass, submitted } = harness(store)

    const summary = pass(at + 60_000)

    // Mutation: drop the `enabled` check → a schedule switched off keeps producing tasks at every
    // instant already materialised.
    expect(summary).toEqual({ rolled: [], fired: [], asked: [], blocked: [], exhausted: [] })
    expect(submitted).toEqual([])
  })
})

describe('a dark wake (M4 §8.1 ruling)', () => {
  it('starts nothing inside one, and the settled pass fires the same instant', () => {
    const store = makeStore()
    const schedule = seedSchedule(store)
    const at = new Date(2026, 10, 19, 9, 0, 0).getTime()
    store.rollOccurrences('p1', [{ scheduleId: schedule.id, at }])
    const submitted: RouterTrigger[] = []
    let settled = false
    const pass = (now: number) =>
      runSchedulePass(
        {
          store,
          capabilities: () => ALL_CAPABILITIES,
          submit: (trigger) => submitted.push(trigger),
          now: () => now,
          settled: () => settled
        },
        now
      )

    // Mutation: drop the settled gate → a run starts inside a dark wake that ends seconds later, its
    // CLI frozen before the first token and failing on a network that is not up yet.
    expect(pass(at + 60_000)).toMatchObject({ fired: [], rolled: [] })
    expect(submitted).toEqual([])
    // Nothing was consumed: the instant is still waiting when the machine really wakes.
    expect(store.listOccurrences(schedule.id).map((occurrence) => occurrence.state)).not.toContain(
      'fired'
    )
    settled = true
    expect(pass(at + 60_000).fired).toEqual([`${schedule.id}:${String(at)}`])
    expect(submitted).toHaveLength(1)
  })
})

import { describe, expect, it, vi } from 'vitest'
import { countPending } from '../../../shared/steward-view-types'
import type { RouterDeps } from './runner-context'
import { writeCard } from './runner-records'
import * as s from './runner.test-support'
import { seedPlannedEndedRun, runEnded } from './runner-runs.test-support'

/**
 * The cards a spent day and a broken ledger write (N-B1 follow-ups, n4, n7, SF-1): one record per
 * question, a person's answer visible, and a failure that does not swallow the next one. Kept apart
 * from `runner.test` so both files stay inside the `max-lines` budget.
 */

const { makeRunner, makeStore, tick, msg, seedRunsToday } = s

/** A card write as the router makes it, with only the ledger and the trigger a card key needs. */
function writeCardFor(
  store: ReturnType<typeof makeStore>,
  decisionId: number,
  input: { kind: 'router-error' | 'stalled'; taskId: string | null },
  projectId = 'p1'
): number {
  const id = writeCard(
    {
      deps: { store } as unknown as RouterDeps,
      decisionId,
      trigger: { ...tick(1), projectId },
      snapshot: null,
      draft: null
    },
    { kind: input.kind, taskId: input.taskId, runId: null, detail: 'the router said so' }
  )
  if (id === null) {
    throw new Error('the fixture claim is not a look; it must write a card')
  }
  return id
}

describe('router runner: cards for the spent day and the broken ledger', () => {
  it('writes one failure card for a project whose snapshot keeps failing, not one per tick', async () => {
    // n7: no run and no task, so the card is about the project. A decision id in the key would mint a
    // new card every tick and the badge would climb with nothing new to say.
    const r = makeRunner({
      snapshot: () => {
        throw new Error('the ledger is unreadable')
      }
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // The spy is implemented once per call: re-spying wraps the previous spy in this file.
    logged.mockClear()

    for (const minute of [1, 2, 3]) {
      await expect(r.submit(tick(minute))).resolves.toMatchObject({ stage: 'failed' })
    }

    const cards = s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')
    expect(cards).toHaveLength(1)
    expect(cards[0].dedupeKey).toBe('failure-project:p1')
    expect(
      logged.mock.calls.filter((call) => String(call[0]).includes('failed to judge'))
    ).toHaveLength(3)
    // The decisions are not deduped: the trigger id is what keeps a claim idempotent, and each one
    // records the failure that was actually judged.
    expect(s.state.store.listDecisions().filter((d) => d.stage === 'applied')).toHaveLength(3)
  })

  it('an idle tick claims, decides nothing, and leaves no decision row behind', async () => {
    const r = makeRunner()
    const trigger = { kind: 'tick' as const, id: 'tick:p1:1', projectId: 'p1', now: 1 }

    await expect(r.submit(trigger)).resolves.toMatchObject({
      handled: false,
      reason: 'nothing-to-do'
    })
    // The idle clock must not fill the ledger: the claim is released instead of settled as a wait.
    expect(s.state.store.listDecisions()).toEqual([])
    expect(s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')).toEqual(
      []
    )

    // A redelivery judges again from scratch — which, still idle, is still no decision and no card.
    await expect(r.submit(trigger)).resolves.toMatchObject({
      handled: false,
      reason: 'nothing-to-do'
    })
    expect(s.state.store.listDecisions()).toEqual([])
    expect(s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')).toEqual(
      []
    )
  })

  it('writes exactly one budget-stop card and one budget decision a day, across ticks', async () => {
    const r = makeRunner()
    seedRunsToday(s.state.store, 20)
    await r.submit(tick(1))
    await r.submit(tick(2))
    await r.submit(tick(3))
    const store = s.state.store
    // The day keeps its one record — the card and the decision behind it — and the ticks after it
    // release their claim instead of concluding an 8 KB snapshot each (N-B1).
    const budgetDecisions = store.listDecisions().filter((d) => d.rule === 'budget-stop')
    expect(budgetDecisions).toHaveLength(1)
    expect(budgetDecisions[0].stage).toBe('applied')
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'budget-stop')).toHaveLength(1)
    // Nothing was settled for the repeats: two claims were released, not concluded.
    expect(store.listDecisions()).toHaveLength(1)
    await expect(r.submit(tick(2))).resolves.toMatchObject({
      handled: false,
      reason: 'nothing-to-do'
    })
    expect(s.state.dispatched).toHaveLength(0)
  })

  it('raises a new failure card once the earlier one was answered', async () => {
    // SF-1: the project-level key must not swallow the next failure after a person acknowledged the
    // first one — the new failure is a new question, and the badge has to show it.
    const r = makeRunner({
      snapshot: () => {
        throw new Error('the ledger is unreadable')
      }
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await r.submit(tick(1))
    const first = s.state.store.listProjectEvents('p1').find((e) => e.kind === 'router-error')
    expect(first?.handled).toBe(false)
    s.state.store.setProjectEventHandled(first?.id ?? 0, true)

    await r.submit(tick(2))

    const cards = s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')
    expect(cards).toHaveLength(2)
    const fresh = cards.at(-1)
    expect(fresh?.dedupeKey?.startsWith('failure-project:p1:')).toBe(true)
    expect(fresh?.dedupeKey).not.toBe('failure-project:p1')
    expect(fresh?.handled).toBe(false)
    expect(cards.filter((e) => !e.handled)).toHaveLength(1)
  })

  it('lets one unanswered failure card absorb every repeat after an answer', async () => {
    // B1: the family already holds an answered card, so the next failure opens a new key — but only
    // once. Every later failure must find that new, still unanswered card and merge into it.
    const r = makeRunner({
      snapshot: () => {
        throw new Error('the ledger is unreadable')
      }
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failures = () =>
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')
    // The badge's own rule, not a local `!handled` filter: a suffixed unanswered card must count 1.
    const pending = () => countPending([], { p1: failures() })

    await r.submit(tick(1))
    s.state.store.setProjectEventHandled(failures()[0]?.id ?? 0, true)

    await r.submit(tick(2))
    expect(failures()).toHaveLength(2)
    expect(pending()).toBe(1)

    // The discriminating case: four more ticks, and the second card keeps absorbing them.
    for (const minute of [3, 4, 5, 6]) {
      await r.submit(tick(minute))
    }
    expect(failures()).toHaveLength(2)
    expect(pending()).toBe(1)

    // Answering it too opens exactly one more question.
    s.state.store.setProjectEventHandled(failures().find((e) => !e.handled)?.id ?? 0, true)
    await r.submit(tick(7))
    expect(failures()).toHaveLength(3)
    expect(pending()).toBe(1)
    expect(
      failures()
        .find((e) => !e.handled)
        ?.dedupeKey?.startsWith('failure-project:p1:')
    ).toBe(true)
  })

  it('keys a reopened failure by its decision, not by the clock', async () => {
    // N3: a wall clock that steps back could hand the new failure the millisecond an answered row
    // already used, and the append would dedupe silently into a card a person put away. The decision
    // id is minted once per claim and only grows.
    const r = makeRunner({
      snapshot: () => {
        throw new Error('the ledger is unreadable')
      }
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failures = () =>
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')

    await r.submit(tick(1))
    s.state.store.setProjectEventHandled(failures()[0]?.id ?? 0, true)
    await r.submit(tick(2))
    const second = failures()[1]
    const decision = s.state.store
      .listDecisions()
      .find((candidate) => candidate.triggerId === 'tick:p1:2')
    expect(second?.dedupeKey).toBe(`failure-project:p1:d${String(decision?.id)}`)
  })

  it('keeps two tasks whose ids share a colon prefix apart', () => {
    // N4: `window:a:1:2` is a colon prefix of `window:a:1:2:3`; unencoded, one task's card key
    // would look like the other's and the family match would fold them into one card.
    const store = makeStore()
    writeCardFor(store, 1, { kind: 'router-error', taskId: 'window:a:1:2' })
    writeCardFor(store, 2, { kind: 'router-error', taskId: 'window:a:1:2:3' })
    writeCardFor(store, 3, { kind: 'router-error', taskId: 'window:a/1:2' })

    const cards = store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')
    expect(cards).toHaveLength(3)
    expect(new Set(cards.map((card) => card.dedupeKey)).size).toBe(3)
    // A reopened card of one task never lands in the family of another.
    store.setProjectEventHandled(cards[0].id, true)
    writeCardFor(store, 4, { kind: 'router-error', taskId: 'window:a:1:2' })
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')).toHaveLength(4)
  })

  it('does not let a task id that reads like a reopened key swallow another task’s card', () => {
    // N4's sharp edge: unencoded, task `window:a:d9`'s base key is exactly the shape of task
    // `window:a`'s reopened key, so an answered `window:a` card would hand its family to the other
    // task's row. Encoding makes `:` a `%3A`, so the two never meet.
    const store = makeStore()
    writeCardFor(store, 1, { kind: 'router-error', taskId: 'window:a' })
    const first = store.listProjectEvents('p1').find((e) => e.kind === 'router-error')
    store.setProjectEventHandled(first?.id ?? 0, true)
    writeCardFor(store, 9, { kind: 'router-error', taskId: 'window:a:d9' })

    writeCardFor(store, 2, { kind: 'router-error', taskId: 'window:a' })

    const cards = store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')
    expect(cards.map((card) => card.taskId)).toEqual(['window:a', 'window:a:d9', 'window:a'])
    expect(cards.find((card) => card.taskId === 'window:a' && !card.handled)?.dedupeKey).toBe(
      'failure-task:window%3Aa:d2'
    )
  })

  it('opens a new key even when the clock lands on the answered card’s millisecond', async () => {
    // N3's discriminating case: the key is the decision's, so a clock that hands the next failure the
    // millisecond the answered card was written must not fold it into that card. The clock is frozen
    // *before* the answered card is written, so its `now` and its row's `at` are the same value and
    // the old wall-clock key would collide every time — not only when two `Date.now()` calls happen
    // to land in one millisecond.
    const r = makeRunner({
      snapshot: () => {
        throw new Error('the ledger is unreadable')
      }
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failures = () =>
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')

    const frozen = 1_760_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(frozen)
    try {
      await r.submit(tick(1))
      s.state.store.setProjectEventHandled(failures()[0]?.id ?? 0, true)
      await r.submit(tick(2))
      const answered = failures()[1]
      expect(answered?.at).toBe(frozen)
      s.state.store.setProjectEventHandled(answered?.id ?? 0, true)
      await r.submit(tick(3))
    } finally {
      clock.mockRestore()
    }

    expect(failures()).toHaveLength(3)
    expect(countPending([], { p1: failures() })).toBe(1)
  })

  it('does not let a dot in a task id act as a wildcard in the reopened-key match', () => {
    // N4: `encodeURIComponent` leaves `.`, `*`, `(` and `)` alone, so the family pattern has to
    // escape them. Unescaped, `win.a`'s pattern matches `winXa`'s reopened key and the two tasks
    // share one card.
    const store = makeStore()
    writeCardFor(store, 1, { kind: 'router-error', taskId: 'win.a' })
    const first = store.listProjectEvents('p1').find((e) => e.kind === 'router-error')
    store.setProjectEventHandled(first?.id ?? 0, true)
    writeCardFor(store, 2, { kind: 'router-error', taskId: 'winXa' })
    const other = store
      .listProjectEvents('p1')
      .find((e) => e.kind === 'router-error' && e.taskId === 'winXa')
    store.setProjectEventHandled(other?.id ?? 0, true)
    // `winXa` reopens first, so its `:d3` key is the newest member of its own family.
    writeCardFor(store, 3, { kind: 'router-error', taskId: 'winXa' })

    writeCardFor(store, 4, { kind: 'router-error', taskId: 'win.a' })

    const dotted = store
      .listProjectEvents('p1')
      .filter((e) => e.kind === 'router-error' && e.taskId === 'win.a')
    expect(dotted).toHaveLength(2)
    expect(dotted.at(-1)?.dedupeKey).toBe('failure-task:win.a:d4')
  })

  it('keeps two projects whose ids share a colon prefix apart', () => {
    // N4 for the project segment: `wt:a` is a colon prefix of `wt:a:1`. The store reads one project's
    // events at a time, so these two never meet in a real family lookup — the case pins the encoded
    // key format, which is what keeps the segments unambiguous if a read ever does span projects.
    const store = makeStore()
    writeCardFor(store, 1, { kind: 'router-error', taskId: null }, 'wt:a')
    writeCardFor(store, 2, { kind: 'router-error', taskId: null }, 'wt:a:1')

    const keys = ['wt:a', 'wt:a:1'].flatMap((projectId) =>
      store
        .listProjectEvents(projectId)
        .filter((e) => e.kind === 'router-error')
        .map((e) => e.dedupeKey)
    )
    expect(keys).toEqual(['failure-project:wt%3Aa', 'failure-project:wt%3Aa%3A1'])
  })

  it('keeps one stall card for a task after a person answered it', () => {
    // N1: the same write path, a kind that is not `router-error` — it must not grow a family.
    const store = makeStore()
    writeCardFor(store, 1, { kind: 'stalled', taskId: 't1' })
    const first = store.listProjectEvents('p1').find((e) => e.kind === 'stalled')
    store.setProjectEventHandled(first?.id ?? 0, true)

    writeCardFor(store, 2, { kind: 'stalled', taskId: 't1' })

    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'stalled')).toHaveLength(1)
  })

  it('records that a message met the spent budget, on the day’s one card', async () => {
    // n4: the written card silences the ticking observation, not a person's intent. The message
    // still gets its decision (and no second card), so the ledger shows why nothing was started.
    const r = makeRunner()
    seedRunsToday(s.state.store, 20)
    await r.submit(tick(1))
    const card = s.state.store.listProjectEvents('p1').find((e) => e.kind === 'budget-stop')
    const before = s.state.store.listDecisions().length

    await expect(r.submit(msg('m-over'))).resolves.toMatchObject({
      handled: true,
      rule: 'budget-stop'
    })

    const decisions = s.state.store.listDecisions()
    expect(decisions).toHaveLength(before + 1)
    expect(decisions.at(-1)).toMatchObject({
      stage: 'applied',
      rule: 'budget-stop',
      produced: { escalation: { projectEventId: card?.id, kind: 'budget-stop' } }
    })
    expect(
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'budget-stop')
    ).toHaveLength(1)
    expect(s.state.dispatched).toHaveLength(0)
  })

  it('keeps one budget card for the day even after it was answered', async () => {
    // The re-key applies to a person's failure cards only: the budget card is the same question for
    // the whole day, answered or not.
    const r = makeRunner()
    seedRunsToday(s.state.store, 20)
    await r.submit(tick(1))
    const card = s.state.store.listProjectEvents('p1').find((e) => e.kind === 'budget-stop')
    s.state.store.setProjectEventHandled(card?.id ?? 0, true)

    await r.submit(msg('m-after-ack'))

    expect(
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'budget-stop')
    ).toHaveLength(1)
  })

  it('records an approval the spent budget could not act on, on the day’s one card', async () => {
    const r = makeRunner()
    seedRunsToday(s.state.store, 20)
    await r.submit(tick(1))
    // A card a person can approve: a full-access project's report-less run, which carries its plan.
    seedPlannedEndedRun(s.state.store, 'r1')
    s.state.store.setProjectPermission('p1', 'full')
    await r.submit(runEnded('r1'))
    const card = s.state.store.listProjectEvents('p1').find((e) => e.kind === 'decision-pending')
    const budgetCard = s.state.store.listProjectEvents('p1').find((e) => e.kind === 'budget-stop')
    const before = s.state.store.listDecisions().length

    await r.handleHumanAction({
      action: 'approve-dispatch-once',
      targetId: `event:${String(card?.id)}`
    })

    const decisions = s.state.store.listDecisions()
    expect(decisions).toHaveLength(before + 1)
    // `answerPending` is called without a `decisionId`, so it writes no decision of its own: the one
    // new row is the judgement recording the budget gate.
    const judged = decisions.filter((d) => d.rule === 'budget-stop')
    expect(judged.length).toBeGreaterThanOrEqual(2)
    expect(judged.at(-1)?.produced).toMatchObject({
      escalation: { projectEventId: budgetCard?.id, kind: 'budget-stop' }
    })
    expect(
      s.state.store.listProjectEvents('p1').filter((e) => e.kind === 'budget-stop')
    ).toHaveLength(1)
    expect(s.state.dispatched).toHaveLength(0)
  })
})

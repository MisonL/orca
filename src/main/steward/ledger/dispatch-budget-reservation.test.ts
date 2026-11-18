/**
 * The budget claim inside one dispatch (M4 §9): a refusal rolls the run back, an affordable
 * dispatch reserves exactly once, and the caps are read inside the same write as the insert.
 */
import { describe, expect, it } from 'vitest'
import { BudgetRefusedError } from './dispatch-budget-reservation'
import { makeStore } from './store-router-fixtures.test-support'

const budget = (
  over: Partial<{
    estimatedUsd: number
    projectUsdCap: number | null
    globalUsdCap: number | null
  }> = {}
) => ({
  dayKey: '2026-11-17',
  estimatedUsd: 1,
  projectUsdCap: 5,
  globalUsdCap: 60,
  ...over
})

const begin = (
  s: ReturnType<typeof makeStore>,
  id: string,
  over: Parameters<typeof budget>[0] = {}
) =>
  s.beginAttemptRun({
    decisionId: 0,
    taskId: `t-${id}`,
    projectId: 'p1',
    goal: 'g',
    acceptance: 'a',
    cwd: '/w',
    budget: budget(over)
  })

describe('beginAttemptRun with a budget', () => {
  it('reserves exactly once for a dispatch that fits', () => {
    const s = makeStore()
    const { runId } = begin(s, 'a')
    // Mutation: reserve outside the transaction (or not at all) → the run exists with no claim, and
    // the next dispatch reads a day that looks empty.
    expect(s.reservationOf(runId)).toMatchObject({ estimatedUsd: 1, settledAt: null })
    expect(s.getRun(runId)?.state).toBe('launching')
  })

  it('refuses the sixth dollar and writes no run at all', () => {
    const s = makeStore()
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      begin(s, id)
    }
    // Mutation: catch the refusal outside the transaction → the sixth run stays `launching` with no
    // reservation, and the ledger holds an attempt nobody can afford.
    expect(() => begin(s, 'f')).toThrow(BudgetRefusedError)
    expect(s.listRuns({}).filter((run) => run.state === 'launching')).toHaveLength(5)
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(5)
  })

  it('names the global cap when it is the one that ran out', () => {
    const s = makeStore()
    begin(s, 'a', { globalUsdCap: 1 })
    try {
      begin(s, 'b', { globalUsdCap: 1 })
      expect.unreachable('the second dispatch should have been refused')
    } catch (error) {
      // Mutation: check the project cap first → the answer names `project` for a day whose global
      // budget is what is actually gone.
      expect(error).toBeInstanceOf(BudgetRefusedError)
      expect((error as BudgetRefusedError).scope).toBe('global')
    }
  })

  it('still names the global cap when both are full', () => {
    const s = makeStore()
    begin(s, 'a', { projectUsdCap: 1, globalUsdCap: 1 })
    try {
      begin(s, 'b', { projectUsdCap: 1, globalUsdCap: 1 })
      expect.unreachable('the second dispatch should have been refused')
    } catch (error) {
      // Mutation: check the project cap first → with both full the card tells a person to look at
      // one project's budget when the whole account is out.
      expect((error as BudgetRefusedError).scope).toBe('global')
    }
  })

  it('gives the day’s money back when an unstarted attempt is rolled back', () => {
    const s = makeStore()
    const { runId } = begin(s, 'a')
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(1)

    expect(s.rollbackUnstartedAttempt(runId)).toBe(true)

    // The attempt never spawned. Mutation: leave the reservation → the deferred tick stays charged
    // for the rest of the day (the orphan sweep counts reclaimed rows as spent by design), and four
    // more deferrals close a $5 day with nothing ever having run.
    expect(s.reservationOf(runId)).toBeNull()
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(0)
  })

  it('keeps a settled reservation when an unstarted attempt is rolled back', () => {
    const s = makeStore()
    const { runId } = begin(s, 'a')
    // The orphan sweep settled this row already (its heartbeat stopped): the money counts as spent
    // by design, and a rollback must not un-spend it. The dispatch's `at` is wall-clock, so the
    // sweep's "now" has to be past that plus three periods.
    expect(s.reclaimOrphanReservations(Date.now() + 20_000 * 3 + 1, 20_000)).toHaveLength(1)
    expect(s.rollbackUnstartedAttempt(runId)).toBe(true)
    // Mutation: drop the `settledAt IS NULL` guard → the settled row is deleted and the day's spend
    // silently drops back to $0 behind the budget's back.
    expect(s.reservationOf(runId)).toMatchObject({ settledAt: expect.any(Number) })
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(1)
  })

  it('leaves everything as it was when no budget is configured', () => {
    const s = makeStore()
    const { runId } = s.beginAttemptRun({
      decisionId: 0,
      taskId: 't-none',
      projectId: 'p1',
      goal: 'g',
      acceptance: 'a',
      cwd: '/w'
    })
    expect(s.reservationOf(runId)).toBeNull()
    expect(s.getRun(runId)?.state).toBe('launching')
  })
})

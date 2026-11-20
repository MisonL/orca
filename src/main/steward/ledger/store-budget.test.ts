/**
 * Budget reservations (M4 §9): claiming is atomic against the day's total, settling happens once,
 * and an orphan is recognised by a stopped heartbeat rather than by age.
 */
import { describe, expect, it } from 'vitest'
import { makeStore } from './store-router-fixtures.test-support'

const claim = (
  s: ReturnType<typeof makeStore>,
  input: Partial<Parameters<ReturnType<typeof makeStore>['claimReservation']>[0]> & {
    runId: string
  }
) =>
  s.claimReservation({
    projectId: 'p1',
    dayKey: '2026-11-17',
    estimatedUsd: 1,
    caps: { projectUsd: 5, globalUsd: 100 },
    at: 1000,
    ...input
  })

describe('claimReservation', () => {
  it('lets five runs race for a $5 cap and stops at the cap', () => {
    const s = makeStore()
    const answers = Array.from({ length: 5 }, (_, index) =>
      claim(s, { runId: `r${String(index)}` })
    )
    // Mutation: read the total, then insert, without the transaction → every claim sees 0 and all
    // five succeed, spending $5 five times over.
    expect(answers.filter((answer) => answer.ok)).toHaveLength(5)
    const sixth = claim(s, { runId: 'r6' })
    expect(sixth).toEqual({ ok: false, reached: 'project', spentUsd: 5, capUsd: 5 })
  })

  it('refuses on the global cap even when the project has room', () => {
    const s = makeStore()
    claim(s, { runId: 'r1', estimatedUsd: 4, caps: { projectUsd: 100, globalUsd: 10 } })
    claim(s, {
      runId: 'r2',
      projectId: 'p2',
      estimatedUsd: 4,
      caps: { projectUsd: 100, globalUsd: 10 }
    })
    // Mutation: check only the project → each project stays under $10 while the account's total is
    // already $8 of $10, and the next $4 sails through.
    expect(
      claim(s, {
        runId: 'r3',
        projectId: 'p3',
        estimatedUsd: 4,
        caps: { projectUsd: 100, globalUsd: 10 }
      })
    ).toEqual({ ok: false, reached: 'global', spentUsd: 8, capUsd: 10 })
  })

  it('checks global before project, so the answer names the tighter one', () => {
    const s = makeStore()
    claim(s, { runId: 'r1', caps: { projectUsd: 1, globalUsd: 1 } })
    // Mutation: check project first → the answer says `project` when both are full, and the card
    // tells a person to ask another project's owner when the whole account is out of budget.
    expect(claim(s, { runId: 'r2', caps: { projectUsd: 1, globalUsd: 1 } })).toMatchObject({
      ok: false,
      reached: 'global'
    })
  })

  it('answers a second claim for the same run with the first reservation', () => {
    const s = makeStore()
    const first = claim(s, { runId: 'r1' })
    const again = claim(s, { runId: 'r1' })
    expect(again).toEqual(first)
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(1)
  })

  it('refuses a project total without a project id instead of saying zero', () => {
    const s = makeStore()
    claim(s, { runId: 'r1', estimatedUsd: 3 })
    // Mutation: answer 0 for a missing projectId → a caller that lost the id reads "nothing spent"
    // and every cap passes; the type refuses this at compile time, and this pins the runtime too.
    expect(() => (s.spentUsd as (...args: unknown[]) => number)('2026-11-17', 'project')).toThrow(
      'needs the projectId'
    )
  })

  it('counts today’s reservations only', () => {
    const s = makeStore()
    claim(s, { runId: 'r1', dayKey: '2026-11-16' })
    expect(s.spentUsd('2026-11-17', 'global')).toBe(0)
  })
})

describe('settleReservation', () => {
  it('settles once: a second settle writes nothing', () => {
    const s = makeStore()
    claim(s, { runId: 'r1', estimatedUsd: 3 })
    expect(s.settleReservation('r1', 2, 2000)).toBe(true)
    // Mutation: drop `AND settledAt IS NULL` → the second settle rewrites the cost, and a run that
    // ended and was then swept is charged twice.
    expect(s.settleReservation('r1', 9, 3000)).toBe(false)
    expect(s.reservationOf('r1')).toMatchObject({ estimatedUsd: 2, settledAt: 2000 })
    expect(s.spentUsd('2026-11-17', 'global')).toBe(2)
  })
})

describe('reclaimOrphanReservations', () => {
  const period = 20_000

  /** A reservation whose run really exists and is in flight: the case the heartbeat is for. */
  const beginLive = (s: ReturnType<typeof makeStore>, id: string) =>
    s.beginAttemptRun({
      decisionId: 0,
      taskId: `t-${id}`,
      projectId: 'p1',
      goal: 'g',
      acceptance: 'a',
      cwd: '/w',
      budget: { dayKey: '2026-11-17', estimatedUsd: 1, projectUsdCap: 5, globalUsdCap: 60 }
    })

  it('does not reclaim a ten-hour run whose heartbeat is current', () => {
    const s = makeStore()
    const { runId } = beginLive(s, 'long')
    const tenHoursLater = Date.now() + 10 * 60 * 60 * 1000
    s.heartbeatReservations(tenHoursLater)
    // Mutation: judge orphans by age (6 hours) → a live ten-hour run is reclaimed mid-flight and its
    // budget handed to someone else.
    expect(s.reclaimOrphanReservations(tenHoursLater, period)).toEqual([])
    expect(s.reservationOf(runId)?.settledAt).toBeNull()
  })

  it('stops renewing a reservation once its run is no longer in flight', () => {
    const s = makeStore()
    const { runId } = beginLive(s, 'ended')
    const at = Date.now()
    s.finishRun(runId, 'finished', at)
    // Mutation: renew every unsettled row regardless of the run → this row is beat for ever and the
    // sweep can never reach it, which is the leak the heartbeat rule exists to catch.
    expect(s.heartbeatReservations(at + 1)).toBe(0)
    expect(
      s.reclaimOrphanReservations(at + period * 3 + 1, period).map((row) => row.runId)
    ).toEqual([runId])
    // ... and the money stays counted, at what it reserved.
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(1)
  })

  it('reclaims an orphan whose heartbeat stopped, and keeps its money counted', () => {
    const s = makeStore()
    claim(s, { runId: 'dead', estimatedUsd: 2 })
    const settled = s.reclaimOrphanReservations(1000 + period * 3 + 1, period)
    expect(settled.map((row) => row.runId)).toEqual(['dead'])
    // Mutation: "reclaim" by deleting the row → the spent money disappears and the day's cap is
    // reset by a crash.
    expect(s.spentUsd('2026-11-17', 'global')).toBe(2)
    expect(s.reclaimOrphanReservations(1000 + period * 6, period)).toEqual([])
  })

  it('leaves a reservation inside the heartbeat window alone', () => {
    const s = makeStore()
    claim(s, { runId: 'alive' })
    expect(s.reclaimOrphanReservations(1000 + period * 3 - 1, period)).toEqual([])
  })
})

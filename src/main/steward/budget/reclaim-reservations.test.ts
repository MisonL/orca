/**
 * The boot sweep for dead owners' reservations (M4 §9): the money stays counted, and the ledger says
 * who it belonged to.
 */
import { describe, expect, it } from 'vitest'
import { makeStore, type Store } from '../ledger/store-router-fixtures.test-support'
import { reclaimDeadReservations } from './reclaim-reservations'

const PERIOD = 60_000

/** A reservation as the dispatch transaction writes one, for a run nobody will settle. */
function claimFor(s: Store, runId: string, estimatedUsd = 2, at = 1_000): void {
  s.claimReservation({
    projectId: 'p1',
    runId,
    dayKey: '2026-11-17',
    estimatedUsd,
    caps: { projectUsd: 50, globalUsd: 100 },
    at
  })
}

describe('reclaimDeadReservations', () => {
  it('closes a dead owner’s reservation, counts its money, and records the audit line', () => {
    const s = makeStore()
    claimFor(s, 'dead')
    const now = 1_000 + PERIOD * 3 + 1
    // Mutation: delete the row instead of settling it → the day's spend drops by a run that may have
    // worked, which is the one direction §9 forbids.
    expect(reclaimDeadReservations(s, now, PERIOD)).toBe(1)
    expect(s.reservationOf('dead')).toMatchObject({ estimatedUsd: 2, settledAt: now })
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(2)
    const audit = s
      .listProjectEvents('p1')
      .filter((event) => event.kind === 'budget-reservation-reclaimed')
    // Mutation: settle without the audit write → a person cannot tell why the day is still charged
    // money no run is using.
    expect(audit).toHaveLength(1)
    expect(JSON.parse(audit[0]?.payload ?? '{}')).toMatchObject({
      runId: 'dead',
      scope: 'global',
      dayKey: '2026-11-17',
      estimatedUsd: 2
    })
  })

  it('leaves a reservation inside the heartbeat window alone', () => {
    const s = makeStore()
    claimFor(s, 'fresh')
    // Mutation: reclaim by age or unconditionally → a live run that started a minute ago loses its
    // claim and the next dispatch spends the same money twice.
    expect(reclaimDeadReservations(s, 1_000 + PERIOD * 3 - 1, PERIOD)).toBe(0)
    expect(s.reservationOf('fresh')?.settledAt).toBeNull()
    expect(
      s.listProjectEvents('p1').filter((e) => e.kind === 'budget-reservation-reclaimed')
    ).toEqual([])
  })

  it('reports what it closed, and closes nothing twice', () => {
    const s = makeStore()
    claimFor(s, 'a')
    claimFor(s, 'b')
    const now = 1_000 + PERIOD * 3 + 1
    expect(reclaimDeadReservations(s, now, PERIOD)).toBe(2)
    // Mutation: settle without the `settledAt IS NULL` guard → the second sweep re-settles, and the
    // audit trail grows a line per boot for one dead run.
    expect(reclaimDeadReservations(s, now + PERIOD * 6, PERIOD)).toBe(0)
    expect(s.spentUsd('2026-11-17', 'global')).toBe(4)
  })

  it('settles a dead owner at the cost its run wrote before dying', () => {
    const s = makeStore()
    claimFor(s, 'dead')
    // The run priced itself at exit; the crash landed between that row and the outcome write.
    s.recordRunCost({
      runId: 'dead',
      provider: 'claude',
      inputTokens: 10,
      outputTokens: 20,
      estimatedUsd: 7.5,
      source: 'session',
      at: 1
    })
    const now = 1_000 + PERIOD * 3 + 1
    // Mutation: reclaim at the reserved estimate -> a run that already reported its bill is
    // charged the guess instead, and the day's spend silently drops to money it did not cost.
    expect(reclaimDeadReservations(s, now, PERIOD)).toBe(1)
    expect(s.reservationOf('dead')).toMatchObject({ estimatedUsd: 7.5, settledAt: now })
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(7.5)
    const audit = s
      .listProjectEvents('p1')
      .find((event) => event.kind === 'budget-reservation-reclaimed')
    expect(JSON.parse(audit?.payload ?? '{}')).toMatchObject({
      runId: 'dead',
      estimatedUsd: 7.5
    })
  })
  it('reclaims at the estimate when the cost row names a source settlement would not price', () => {
    const s = makeStore()
    claimFor(s, 'dead')
    // A row no writer of this build produces: settlement folds an unknown source to run-count and
    // keeps the estimate, so reclaim must fold the same way instead of honouring the figure.
    const db = (
      s as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }
    ).db
    db.prepare(
      "INSERT INTO steward_run_costs (runId, provider, inputTokens, outputTokens, estimatedUsd, source, at) VALUES ('dead', 'claude', 1, 1, 9, 'legacy', 1)"
    ).run()
    const now = 1_000 + PERIOD * 3 + 1
    expect(reclaimDeadReservations(s, now, PERIOD)).toBe(1)
    expect(s.reservationOf('dead')?.estimatedUsd).toBe(2)
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(2)
  })
  it('reclaims at the estimate when the cost figure is text SQL would have accepted', () => {
    const s = makeStore()
    claimFor(s, 'dead')
    // The probe the re-review ran: a REAL column stores text, and SQL considers
    // 'abc' >= 0 true. The sweep must fold the row like settlement does, not trust its WHERE.
    const db = (
      s as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }
    ).db
    db.prepare(
      `INSERT INTO steward_run_costs
         (runId, provider, inputTokens, outputTokens, estimatedUsd, source, at)
         VALUES ('dead', 'claude', 1, 1, 'abc', 'session', 1)`
    ).run()
    const now = 1_000 + PERIOD * 3 + 1
    expect(reclaimDeadReservations(s, now, PERIOD)).toBe(1)
    expect(s.reservationOf('dead')?.estimatedUsd).toBe(2)
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(2)
  })
})

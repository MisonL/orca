/**
 * Settling a reservation when the run's outcome lands (M4 §9), through the real outcome write: the
 * money a run costs becomes a fact in the same commit that says the run ended.
 */
import { describe, expect, it } from 'vitest'
import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import { claim, makeStore, type Store } from './store-router-fixtures.test-support'

const BUDGET = {
  dayKey: '2026-11-17',
  estimatedUsd: 2,
  projectUsdCap: 5,
  globalUsdCap: 60
}

/** One claimed decision and the run its dispatch started, with a reservation of $2. */
function dispatched(s: Store): { decisionId: number; runId: string } {
  const { id } = claim(s)
  const { runId } = s.beginAttemptRun({
    decisionId: id,
    taskId: 't1',
    projectId: 'p1',
    goal: 'g',
    acceptance: 'a',
    cwd: '/w',
    budget: BUDGET
  })
  return { decisionId: id, runId }
}

/** The real conclusion path: what `conclude` calls when a verdict settles a run. */
function conclude(
  s: Store,
  decisionId: number,
  runId: string,
  outcome: StewardRunOutcome['outcome'],
  at = 5000
): void {
  s.settleAcceptance({
    decisionId,
    evidenceJson: '{}',
    outcome: { runId, taskId: 't1', outcome, evidenceJson: '{}', decidedBy: 'auto', at }
  })
}

describe('settling a reservation when its run concludes', () => {
  it('closes the reservation at the reserved amount when nothing priced the run', () => {
    const s = makeStore()
    const { decisionId, runId } = dispatched(s)
    conclude(s, decisionId, runId, 'accepted')
    // Mutation: drop the settle call from the outcome write → the reservation stays open for ever and
    // the money is "in use" after the run it was promised to is over.
    expect(s.reservationOf(runId)).toMatchObject({
      estimatedUsd: 2,
      settledAt: expect.any(Number)
    })
  })

  it('closes it at the priced reading, unclamped', () => {
    const s = makeStore()
    const { decisionId, runId } = dispatched(s)
    s.recordRunCost({
      runId,
      provider: 'claude',
      inputTokens: 10,
      outputTokens: 20,
      estimatedUsd: 7.5,
      source: 'session',
      at: 1
    })
    conclude(s, decisionId, runId, 'failed')
    // Mutation: settle at the reservation whenever a row exists, or clamp to it → the real bill is
    // thrown away and the day keeps money that has already been spent.
    expect(s.reservationOf(runId)?.estimatedUsd).toBe(7.5)
    expect(s.spentUsd('2026-11-17', 'project', 'p1')).toBe(7.5)
  })

  it('settles once: a second conclusion of the same run writes nothing', () => {
    const s = makeStore()
    const { decisionId, runId } = dispatched(s)
    conclude(s, decisionId, runId, 'evidence-passed')
    const firstSettle = s.reservationOf(runId)?.settledAt
    s.recordRunCost({
      runId,
      provider: 'claude',
      inputTokens: 1,
      outputTokens: 1,
      estimatedUsd: 99,
      source: 'tokens',
      at: 2
    })
    conclude(s, decisionId, runId, 'accepted')
    // Mutation: drop the `settledAt IS NULL` guard → the run is re-billed at the reading that arrived
    // after it ended, and the day's total moves behind nobody's back.
    expect(firstSettle).toEqual(expect.any(Number))
    expect(s.reservationOf(runId)).toMatchObject({
      estimatedUsd: 2,
      settledAt: firstSettle
    })
  })

  it('leaves a run that holds no reservation alone', () => {
    const s = makeStore()
    const { id } = claim(s)
    const { runId } = s.beginAttemptRun({
      decisionId: id,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptance: 'a',
      cwd: '/w'
    })
    // Mutation: throw when no reservation row exists → every attempt started before the budget was
    // enabled becomes unrecordable.
    expect(() => conclude(s, id, runId, 'accepted')).not.toThrow()
    expect(s.reservationOf(runId)).toBeNull()
  })
})

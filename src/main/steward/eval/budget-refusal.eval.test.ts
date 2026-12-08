/**
 * Eval journey: a day that cannot afford an attempt refuses it, visibly.
 *
 * The §9 dollar budget compiles from the profile into the router's `budget` reader; the fake host
 * claims exactly like the real dispatch transaction does. The journey pins that a maxed-out day ends
 * a message as a recorded refusal — no run, no dispatch, and a judgement whose reason names the
 * spend — rather than as silence.
 */
import { describe, expect, it } from 'vitest'
import { localDayKey } from '../budget/budget-plan'
import { budgetOf, createEvalWorld, EVAL_NOW } from './eval-world.test-support'

describe('eval: the dollar budget refuses what the day cannot afford', () => {
  it('refuses the dispatch and records why, without starting a run', async () => {
    const world = createEvalWorld({
      budget: budgetOf({ enabled: true, estimatedUsdPerAttempt: 1, projectUsdCapPerDay: 5 })
    })
    world.seedProject()
    // Today already holds $5 of the $5 project cap.
    world.store.claimReservation({
      projectId: 'p1',
      runId: 'spent-today',
      dayKey: localDayKey(EVAL_NOW),
      estimatedUsd: 5,
      caps: { projectUsd: null, globalUsd: null },
      at: 1
    })

    const delivery = await world.deliverIm({ text: 'fix the build' })
    await world.drain()

    // The fake host records the attempt before it claims (so `dispatched` is not the signal here);
    // what must not exist is a run, and the judgement must say why.
    expect(world.store.listRuns()).toEqual([])
    const refusal = world.store
      .listDecisions()
      .find((decision) => decision.triggerId === delivery.externalId)
    // Mutation: swallow the refusal (or drop the budget from the dispatch) → the day is silently
    // overspent and there is no judgement to read.
    expect(refusal?.verdict.reason).toContain('budget is spent')
    expect(refusal?.verdict.reason).toContain('$5.00')
  })
})

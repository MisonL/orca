/**
 * The v3 look branch (M5 §4.1): a look trigger dispatches the fixed template intent — restricted,
 * readonly, no draft read — and never rides the auto-retry. Every other external source keeps the
 * v2 decision byte for byte (the frozen v2 copy in `ruleset-versions.test.ts` proves the history).
 */
import { describe, expect, it } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { StewardTask } from '../ledger/types'
import { LOOK_AROUND_CRITERIA, LOOK_AROUND_GOAL } from '../look/look-template'
import { evaluate } from './evaluate'
import {
  draftPlan,
  endedRun,
  externalTrigger,
  routedSnapshot,
  runEndedTrigger
} from './evaluate.test-support'

function lookTrigger(): RouterTrigger {
  return {
    kind: 'external',
    id: 'external:look:p1:2026-12-09',
    projectId: 'p1',
    source: 'look-around',
    summary: 'the daily read-only look',
    rawRef: { source: 'look-around', externalId: 'look:p1:2026-12-09' },
    plannedAt: null,
    originKey: 'look:p1:2026-12-09'
  }
}

function lookTask(): StewardTask {
  return {
    id: 't1',
    projectId: 'p1',
    goal: 'g',
    acceptance: 'a',
    state: 'running',
    createdAt: 1,
    attemptCount: 1,
    acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false }),
    parentTaskId: null,
    handledAt: null,
    source: 'look-around'
  }
}

describe('evaluate: the look branch (v3)', () => {
  it('dispatches the fixed template: restricted, readonly, template goal, no task', () => {
    const verdict = evaluate(routedSnapshot({ originInFlight: false }), lookTrigger(), null)
    expect(verdict).toMatchObject({
      rule: 'external-task',
      kind: 'dispatch',
      dispatch: {
        taskId: null,
        goal: LOOK_AROUND_GOAL,
        acceptance: { criteria: [...LOOK_AROUND_CRITERIA], readonly: true },
        agent: 'claude',
        permission: 'restricted',
        attemptOf: null
      }
    })
  })

  it('keeps the budget stop ahead of the look: a spent day records the project card instead', () => {
    const verdict = evaluate(
      routedSnapshot({
        originInFlight: false,
        budget: { projectRunsToday: 20, globalRunsToday: 20 },
        budgetStopOpen: true
      }),
      lookTrigger(),
      null
    )
    expect(verdict).toMatchObject({ rule: 'budget-stop', kind: 'budget' })
  })

  it('waits while the day slot is in flight, like every external object', () => {
    const verdict = evaluate(routedSnapshot({ originInFlight: true }), lookTrigger(), null)
    expect(verdict).toMatchObject({ rule: 'wait', kind: 'wait' })
  })

  it('leaves the github decision exactly as v2 made it', () => {
    const verdict = evaluate(
      routedSnapshot({ originInFlight: false }),
      externalTrigger(),
      draftPlan()
    )
    expect(verdict).toMatchObject({
      rule: 'external-task',
      kind: 'dispatch',
      dispatch: {
        goal: 'fix the build',
        acceptance: { criteria: ['pnpm test passes'], readonly: false },
        permission: 'standard'
      }
    })
  })

  it('never auto-retries a look task, while a plain task still retries', () => {
    const look = evaluate(
      routedSnapshot({ tasks: [lookTask()], targetRun: endedRun() }),
      runEndedTrigger(),
      null
    )
    expect(look).toMatchObject({ rule: 'wait', kind: 'wait' })
    const plain = evaluate(routedSnapshot({ targetRun: endedRun() }), runEndedTrigger(), null)
    expect(plain.rule).toBe('retry-run')
  })
})

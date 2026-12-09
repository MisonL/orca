/**
 * Eval journey (A-M5-9): a due look goes through the real router runner and comes back as a
 * settled look whose day slot is spent exactly once.
 *
 * The full path under test: the pass's schedule and admission → the real `runner.submit` → the
 * fake host's dispatch (`beginAttemptRun`: origin claim + run row) → the ledger. The settlement is
 * written the way the host writes it when evidence passed, without a real acceptance session — a
 * look owes nobody an answer (§4.8). A regression anywhere between the pass and the dispatch shows
 * here as a missing run, a wrong template, or a day slot spent twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runLookPassOnce } from '../look/look-pass'
import { lookOriginKeyOf } from '../look/look-schedule'
import { LOOK_AROUND_CRITERIA, LOOK_AROUND_GOAL } from '../look/look-template'
import { createEvalWorld, type EvalWorld } from './eval-world.test-support'

const LOOK_NOW = new Date(2026, 11, 9, 12).getTime()

/** The pass wired to the world's real runner: the composition the host builds. */
function passOn(world: EvalWorld): () => ReturnType<typeof runLookPassOnce> {
  return () =>
    runLookPassOnce({
      store: world.store,
      settings: () => ({ enabled: true }),
      now: Date.now,
      awakeSince: (wall) => Date.now() - wall,
      stopRun: async () => ({ stopped: true, ptyKilled: true }),
      submit: (trigger) => world.runner.submit(trigger)
    })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(LOOK_NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('eval: a due look reaches dispatch and settles without asking anyone', () => {
  it('dispatches the read-only template in the checkout and records the day slot', async () => {
    const world = createEvalWorld()
    world.seedProject()
    const daySlot = lookOriginKeyOf('p1', LOOK_NOW)
    await passOn(world)()

    // One dispatch request, and it is the template's own shape (§4.1).
    expect(world.dispatched).toHaveLength(1)
    expect(world.dispatched[0]).toMatchObject({
      projectId: 'p1',
      goal: LOOK_AROUND_GOAL,
      permission: 'restricted',
      acceptance: { criteria: [...LOOK_AROUND_CRITERIA], readonly: true },
      // A look runs in the checkout itself: no separate worktree is cut for it (§4.2).
      cwd: '/w',
      worktreeId: '/w',
      originKey: daySlot,
      taskSource: 'look-around'
    })

    // The request is not the run: the ledger row carries the look's provenance onto the task.
    const runs = world.store.listRuns()
    expect(runs).toHaveLength(1)
    expect(world.store.getTask(runs[0].taskId)?.source).toBe('look-around')
    // The day slot is one trigger row, accepted once the router took it.
    expect(world.store.getTrigger(daySlot)).toMatchObject({ state: 'accepted' })
    expect(world.store.listTriggersByOrigin('p1', daySlot)).toHaveLength(1)
  })

  it('settles evidence-passed without a card, keeps the streak clean, and never spends the day twice', async () => {
    const world = createEvalWorld()
    world.seedProject()
    const daySlot = lookOriginKeyOf('p1', LOOK_NOW)
    const pass = passOn(world)
    await pass()

    const run = world.store.listRuns()[0]
    // The settlement the host writes when the evidence passed — no acceptance session runs here.
    world.store.finishRun(run.id, 'finished', LOOK_NOW)
    const decisionId = world.store.claimTrigger({
      projectId: 'p1',
      taskId: run.taskId,
      runId: run.id,
      triggerId: `ending:${run.id}`,
      inputJson: '{}'
    }).id

    // The barrier (§4.6): an acceptance that has not landed yet is not a failure. The run is
    // terminal, but its ending decision still waits — this pass must classify nothing.
    await pass()
    expect(world.store.getLookState('p1')?.lastClassifiedRunId ?? null).toBeNull()
    expect(world.store.getLookState('p1')?.failureStreak ?? 0).toBe(0)

    world.store.settleAcceptance({
      decisionId,
      outcome: {
        runId: run.id,
        taskId: run.taskId,
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: LOOK_NOW
      }
    })

    // `evidence-passed` keeps the claim for the person a plain task would wait on (§5.1) — a look
    // has no such person, so the router's accept-report branch releases the slot itself
    // (`runner-settlement.ts`). A store-level settlement bypasses that branch; calling what it
    // calls proves the release on the claim the real dispatch actually took.
    expect(world.store.originClaimHolder('p1', daySlot)).not.toBeNull()
    world.store.releaseOriginClaimForRun(run.id)
    expect(world.store.originClaimHolder('p1', daySlot)).toBeNull()

    // The classifier reads the cleared ending: no failure, the latch moves past this run.
    await pass()
    expect(world.store.getLookState('p1')).toMatchObject({
      failureStreak: 0,
      lastClassifiedRunId: run.id
    })
    // Nothing waits for a person: a look leaves suggestions, never cards (§4.8).
    expect(
      world.store.listDecisions({ projectId: 'p1' }).filter((d) => d.stage === 'pending')
    ).toEqual([])

    // The same day again: the due check and the slot dedupe together spend nothing more.
    await pass()
    await pass()
    expect(world.dispatched).toHaveLength(1)
    expect(world.store.listTriggersByOrigin('p1', daySlot)).toHaveLength(1)
  })
})

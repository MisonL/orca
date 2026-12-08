/**
 * Eval journey: an allowed chat message becomes a dispatched run.
 *
 * The full path under test is platform delivery → `deliverImEvent` (binding, allow-list, share,
 * admission) → the real router's submit → the fake host's dispatch. A regression anywhere between
 * the adapter and the dispatch double shows here as a missing run, a missing ledger row, or a row
 * that never leaves `delivery-pending`.
 */
import { describe, expect, it } from 'vitest'
import { createEvalWorld } from './eval-world.test-support'

describe('eval: an allowed IM message reaches dispatch', () => {
  it('dispatches the message and marks its trigger row accepted', async () => {
    const world = createEvalWorld()
    world.seedProject()

    // The text differs from the fake draftPlan's constant goal on purpose: the goal assertion can
    // only prove the dispatch happened, while the summary proves the message text itself travelled.
    const delivery = await world.deliverIm({ text: 'fix the flaky build' })
    expect(delivery.ack).toBe('accepted')
    await world.drain()

    expect(world.dispatched).toHaveLength(1)
    expect(world.dispatched[0]).toMatchObject({ projectId: 'p1' })
    // One dispatch request is not one run: the request is recorded before the ledger claim, so the
    // run row is what says the work actually started.
    expect(world.store.listRuns()).toHaveLength(1)
    expect(world.store.getTrigger(delivery.externalId)).toMatchObject({
      state: 'accepted',
      summary: expect.stringContaining('fix the flaky build')
    })
  })

  it('answers a platform replay as duplicate and never dispatches twice', async () => {
    const world = createEvalWorld()
    world.seedProject()

    await world.deliverIm({ text: 'fix the build', messageId: 'm-9' })
    await world.drain()
    const replay = await world.deliverIm({ text: 'fix the build', messageId: 'm-9' })
    await world.drain()

    // Mutation: drop the externalId uniqueness from the delivery path → the replay starts a second
    // run on the same message.
    expect(replay.ack).toBe('duplicate')
    expect(world.dispatched).toHaveLength(1)
  })
})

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

    const delivery = await world.deliverIm({ text: 'fix the build' })
    expect(delivery.ack).toBe('accepted')
    await world.drain()

    expect(world.dispatched).toHaveLength(1)
    expect(world.dispatched[0]).toMatchObject({ projectId: 'p1' })
    expect(world.dispatched[0]?.goal).toContain('fix the build')
    // The pending row is the durability the ack promised; the router taking it is what advances it.
    expect(world.store.getTrigger(delivery.externalId)?.state).toBe('accepted')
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

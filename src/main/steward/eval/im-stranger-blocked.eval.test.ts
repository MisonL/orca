/**
 * Eval journey: a stranger's message is recorded, refused, and never becomes work.
 *
 * §5.3 #1's allow-list sits in the admission gate (`senderAllowed`); the point of this journey is
 * that the refusal is durable (a `skipped` row with its reason) rather than a silent drop, and that
 * nothing reaches the router.
 */
import { describe, expect, it } from 'vitest'
import { createEvalWorld } from './eval-world.test-support'

describe('eval: a stranger cannot drive the steward', () => {
  it('records not-authorized, acknowledges the platform, and dispatches nothing', async () => {
    const world = createEvalWorld()
    world.seedProject()

    const delivery = await world.deliverIm({
      text: 'do things',
      from: { kind: 'slack-user-id', value: 'U-stranger' }
    })
    await world.drain()

    expect(delivery.ack).toBe('blocked')
    expect(world.dispatched).toEqual([])
    expect(world.store.listRuns()).toEqual([])
    expect(world.store.getTrigger(delivery.externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'not-authorized'
    })
  })
})

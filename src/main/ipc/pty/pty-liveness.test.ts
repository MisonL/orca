import { beforeEach, describe, expect, it, vi } from 'vitest'

// The daemon modules are replaced wholesale: a unit test must never reach a real daemon, and the
// contract under test is precisely "what does a partial inventory mean".
const harness = vi.hoisted(() => ({
  provider: {} as unknown,
  holding: false,
  adapters: [] as unknown[]
}))

vi.mock('../../daemon/daemon-provider-state', () => ({
  getDaemonProvider: () => harness.provider
}))

vi.mock('../../daemon/daemon-provider-routing', () => ({
  getAllDaemonAdapters: () => harness.adapters
}))

vi.mock('../../daemon/daemon-newer-protocol-hold', () => ({
  isHoldingForNewerProtocolDaemon: () => harness.holding
}))

import { listLivePtyIds } from './pty-liveness'

function adapter(sessions: () => Promise<{ sessionId: string }[]>, protocolVersion = 3) {
  return { protocolVersion, listSessions: sessions }
}

beforeEach(() => {
  harness.provider = {}
  harness.holding = false
  harness.adapters = []
})

describe('listLivePtyIds', () => {
  it('collects the session ids of every daemon generation', async () => {
    harness.adapters = [
      adapter(async () => [{ sessionId: 'pty-a' }, { sessionId: 'pty-b' }]),
      adapter(async () => [{ sessionId: 'pty-c' }], 2)
    ]
    const live = await listLivePtyIds()
    expect([...live.ids].sort()).toEqual(['pty-a', 'pty-b', 'pty-c'])
    expect(live.complete).toBe(true)
  })

  it('reports an incomplete inventory when one generation cannot be listed', async () => {
    harness.adapters = [
      adapter(async () => [{ sessionId: 'pty-a' }]),
      adapter(async () => {
        throw new Error('daemon unreachable')
      }, 2)
    ]
    const live = await listLivePtyIds()
    // A generation that failed to answer may still own sessions, so silence is not "none".
    expect(live.complete).toBe(false)
  })

  it('reports an incomplete inventory when there is no daemon provider at all', async () => {
    harness.provider = null
    const live = await listLivePtyIds()
    expect(live.complete).toBe(false)
    expect(live.ids.size).toBe(0)
  })

  it('reports an incomplete inventory while a newer daemon is held', async () => {
    harness.holding = true
    harness.adapters = [adapter(async () => [{ sessionId: 'pty-a' }])]
    expect((await listLivePtyIds()).complete).toBe(false)
  })
})

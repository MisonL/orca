import { beforeEach, describe, expect, it, vi } from 'vitest'

// The daemon modules are replaced wholesale: a unit test must never reach a real daemon, and the
// contract under test is precisely "what does a partial inventory mean".
const harness = vi.hoisted(() => ({
  provider: {} as unknown,
  holding: false,
  adapters: [] as unknown[],
  /** Protocol versions whose older daemon still has a live pid file. */
  legacyAlive: new Set<number>(),
  runtimeDirUnavailable: false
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

vi.mock('../../daemon/daemon-launch-paths', () => ({
  getDaemonRuntimeDir: () => {
    if (harness.runtimeDirUnavailable) {
      throw new Error('no user data path')
    }
    return '/tmp/orca-runtime'
  }
}))

vi.mock('../../daemon/daemon-legacy-process-liveness', () => ({
  legacyDaemonProcessMayBeAlive: (_runtimeDir: string, protocolVersion: number) =>
    harness.legacyAlive.has(protocolVersion)
}))

vi.mock('../../daemon/daemon-protocol-version', () => ({
  PREVIOUS_DAEMON_PROTOCOL_VERSIONS: [54, 53]
}))

import { listLivePtyIds } from './pty-liveness'

function adapter(sessions: () => Promise<{ sessionId: string }[]>, protocolVersion = 3) {
  return { protocolVersion, listSessions: sessions }
}

beforeEach(() => {
  harness.provider = {}
  harness.holding = false
  harness.adapters = []
  harness.legacyAlive = new Set<number>()
  harness.runtimeDirUnavailable = false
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

  it('reports an incomplete inventory while an older daemon without an adapter may be alive', async () => {
    harness.adapters = [adapter(async () => [{ sessionId: 'pty-a' }], 54)]
    // Generation 53 never became an adapter (its socket failed), so it cannot be listed — but its
    // pid file names a live process. A session it still holds would be missing from `ids`.
    harness.legacyAlive = new Set([53])
    const live = await listLivePtyIds()
    expect(live.complete).toBe(false)
    expect([...live.ids]).toEqual(['pty-a'])
  })

  it('stays complete when the older generations are provably gone', async () => {
    harness.adapters = [adapter(async () => [{ sessionId: 'pty-a' }], 54)]
    harness.legacyAlive = new Set()
    expect((await listLivePtyIds()).complete).toBe(true)
  })

  it('ignores an older generation that already answered through an adapter', async () => {
    harness.adapters = [adapter(async () => [{ sessionId: 'pty-a' }], 53)]
    // 53's pid file is live, but it is the very generation that answered: nothing is unlisted there.
    harness.legacyAlive = new Set([53])
    expect((await listLivePtyIds()).complete).toBe(true)
  })

  it('reports an incomplete inventory when the runtime directory cannot be read', async () => {
    harness.adapters = [adapter(async () => [{ sessionId: 'pty-a' }])]
    harness.runtimeDirUnavailable = true
    // Without the directory there is no way to rule out an adapterless generation.
    expect((await listLivePtyIds()).complete).toBe(false)
  })
})

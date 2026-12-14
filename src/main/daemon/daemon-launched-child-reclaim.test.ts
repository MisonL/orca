import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { launchDaemonChild } from './daemon-launched-child'
import type { DaemonChildSpawnOptions } from './daemon-launched-child-spawn'

const { spawnMock, reclaimMock, scopeMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  reclaimMock: vi.fn(async (_path: string) => true),
  scopeMock: vi.fn(() => false)
}))

vi.mock('./daemon-launched-child-spawn', () => ({ spawnDaemonChildProcess: spawnMock }))
vi.mock('./daemon-cgroup-scope', () => ({ isDurableDaemonScopeSupported: scopeMock }))
vi.mock('./daemon-spawner', () => ({ unlinkOwnedDaemonPidFile: vi.fn(() => true) }))
vi.mock('./daemon-endpoint-reclaim', () => ({ reclaimProvenDeadEndpoint: reclaimMock }))

type FakeDaemonChild = EventEmitter & {
  pid: number
  disconnect: Mock
  unref: Mock
  exitCode: number | null
  signalCode: NodeJS.Signals | null
}

const OPTIONS: DaemonChildSpawnOptions = {
  entryPath: '/fake/app/out/main/daemon-entry.js',
  forkEntryPath: '/fake/app/out/main/daemon-entry.js',
  userDataPath: '/fake/userData',
  socketPath: '/fake/socket',
  tokenPath: '/fake/token',
  pidPath: '/fake/daemon.pid',
  launchNonce: 'nonce-a',
  macosLoginSessionWatch: false,
  // Short enough to keep the suite quick, long enough that the retry's ready ping wins the race.
  startupTimeoutMs: 20
}

/** pid 0 keeps the failure cleanup from signalling a real process; exitCode 0 says it already left. */
function fakeDaemonChild(): FakeDaemonChild {
  const child: FakeDaemonChild = Object.assign(new EventEmitter(), {
    pid: 0,
    disconnect: vi.fn(),
    unref: vi.fn(),
    exitCode: null,
    signalCode: null
  })
  child.exitCode = 0
  return child
}

afterEach(() => {
  vi.clearAllMocks()
  spawnMock.mockReset()
  reclaimMock.mockReset()
  reclaimMock.mockResolvedValue(true)
  scopeMock.mockReturnValue(false)
})

describe('launchDaemonChild over a stale endpoint', () => {
  it('reclaims a proven-dead endpoint and retries the launch once', async () => {
    spawnMock.mockImplementation(() => fakeDaemonChild())

    await expect(launchDaemonChild(OPTIONS)).rejects.toThrow('Daemon startup timed out')

    expect(reclaimMock).toHaveBeenCalledTimes(1)
    expect(reclaimMock).toHaveBeenCalledWith('/fake/socket')
    expect(spawnMock).toHaveBeenCalledTimes(2)
    // The retry must not reuse the failed attempt's nonce: its pid record would collide.
    const secondOptions: DaemonChildSpawnOptions = spawnMock.mock.calls[1]?.[0]
    expect(secondOptions.launchNonce).not.toBe(OPTIONS.launchNonce)
  })

  it('does not retry when the endpoint is not proven dead', async () => {
    spawnMock.mockImplementation(() => fakeDaemonChild())
    reclaimMock.mockResolvedValue(false)

    await expect(launchDaemonChild(OPTIONS)).rejects.toThrow('Daemon startup timed out')

    expect(reclaimMock).toHaveBeenCalledTimes(1)
    expect(spawnMock).toHaveBeenCalledTimes(1)
  })

  it('resolves with the retried launch when the reclaimed endpoint lets the daemon start', async () => {
    const first = fakeDaemonChild()
    const second = fakeDaemonChild()
    spawnMock.mockReturnValueOnce(first).mockImplementationOnce(() => {
      // The retry's daemon becomes ready on the next tick, well inside its own budget.
      setTimeout(() => {
        second.emit('message', {
          type: 'ready',
          pid: 5150,
          startedAtMs: 1_700_000_000_000,
          linuxStartTicks: '42',
          bootId: 'boot-b'
        })
      }, 0)
      return second
    })

    await expect(launchDaemonChild(OPTIONS)).resolves.toMatchObject({ identity: { pid: 5150 } })
    expect(reclaimMock).toHaveBeenCalledTimes(1)
    expect(spawnMock).toHaveBeenCalledTimes(2)
  })
})

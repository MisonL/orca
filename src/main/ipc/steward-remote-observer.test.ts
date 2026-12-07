/**
 * The desktop's remote-half (M4 §6.2 C-M4-6, §6.4): a read that cannot be made says why in the
 * view's own words, and an answer that never reached the instance is reported to the caller — never
 * written into this machine's ledger, because the remote card's id has no meaning here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getLedgerMock, handleHandlers } from './steward-test-support'
import {
  answerOnce,
  controlOnce,
  installStewardDesktopRpcBridge,
  readOnce,
  registerStewardObserverHandlers,
  type StewardDesktopRpcBridge
} from './steward-remote-observer'

beforeEach(() => {
  getLedgerMock.mockReset()
  registerStewardObserverHandlers()
})

function bridge(response: unknown): StewardDesktopRpcBridge & { call: ReturnType<typeof vi.fn> } {
  return { call: vi.fn(async () => response as never) }
}

describe('steward remote observer', () => {
  it('reports unreachable when no dialer is installed at all', async () => {
    installStewardDesktopRpcBridge(null)
    // Mutation: answer `reachable: true, result: { rows: [] }` with no bridge — an authoritative-looking empty list.
    expect(await readOnce('env-1', 'steward.read.projects', {})).toEqual({
      reachable: false,
      reason: 'unreachable'
    })
  })

  it('maps a refusal by its code instead of flattening every failure into unreachable', async () => {
    const forbidden = bridge({
      id: '1',
      ok: false,
      error: { code: 'forbidden', message: 'not granted' },
      _meta: {}
    })
    installStewardDesktopRpcBridge(forbidden)
    // Mutation: map every failure to 'unreachable' → a stale pairing reads as a dead host and the
    // person re-pairs the network instead of the device.
    expect(await readOnce('env-1', 'steward.read.projects', {})).toEqual({
      reachable: false,
      reason: 'forbidden'
    })
    const noSteward = bridge({
      id: '2',
      ok: false,
      error: { code: 'steward_unavailable', message: 'none' },
      _meta: {}
    })
    installStewardDesktopRpcBridge(noSteward)
    expect(await readOnce('env-1', 'steward.read.projects', {})).toEqual({
      reachable: false,
      reason: 'no-steward'
    })
    const broken: StewardDesktopRpcBridge = {
      call: async () => {
        throw new Error('socket closed')
      }
    }
    installStewardDesktopRpcBridge(broken)
    expect(await readOnce('env-1', 'steward.read.projects', {})).toEqual({
      reachable: false,
      reason: 'unreachable'
    })
    installStewardDesktopRpcBridge(null)
  })

  it('dials exactly the environment the caller named', async () => {
    const server = bridge({
      id: '1',
      ok: true,
      result: { ledgerMaxUpdatedAt: 9, rows: [] },
      _meta: {}
    })
    installStewardDesktopRpcBridge(server)
    const answer = await readOnce('env-7', 'steward.read.projects', { sinceAt: 3 })
    expect(answer).toEqual({ reachable: true, result: { ledgerMaxUpdatedAt: 9, rows: [] } })
    // Mutation: drop the environment and use a "default" one → this lands on the wrong instance.
    expect(server.call).toHaveBeenCalledWith('env-7', 'steward.read.projects', { sinceAt: 3 })
    installStewardDesktopRpcBridge(null)
  })

  it('refuses a method the observer never exposes, and a read with no environment', async () => {
    const server = bridge({ id: '1', ok: true, result: {}, _meta: {} })
    installStewardDesktopRpcBridge(server)
    const handler = handleHandlers.get('steward:remote:read')
    if (handler === undefined) {
      throw new Error('steward:remote:read was not registered')
    }
    // Mutation: forward any method name → the call lands on `steward.control`.
    expect(
      await handler({}, { environmentId: 'env-1', method: 'steward.control', params: {} })
    ).toEqual({ reachable: false, reason: 'unreachable' })
    expect(await handler({}, { method: 'steward.read.projects', params: {} })).toEqual({
      reachable: false,
      reason: 'unknown-environment'
    })
    // Neither refusal reached the socket.
    expect(server.call).not.toHaveBeenCalled()
    installStewardDesktopRpcBridge(null)
  })

  it('passes the environment through an answer, and never writes to this machine ledger', async () => {
    const server = bridge({ id: '1', ok: true, result: {}, _meta: {} })
    installStewardDesktopRpcBridge(server)
    const answer = await answerOnce('env-3', { action: 'acknowledge', targetId: 'event:12' })
    expect(answer).toEqual({ ok: true })
    expect(server.call).toHaveBeenCalledWith('env-3', 'steward.humanAction', {
      action: 'acknowledge',
      targetId: 'event:12'
    })
    installStewardDesktopRpcBridge(null)
  })

  it('reports an undelivered answer to the caller without touching the local ledger', async () => {
    installStewardDesktopRpcBridge(null)
    const handler = handleHandlers.get('steward:remote:answer')
    if (handler === undefined) {
      throw new Error('steward:remote:answer was not registered')
    }
    const answer = await handler(
      {},
      { environmentId: 'env-1', action: 'acknowledge', targetId: 'event:12' }
    )
    // Mutation: restore the old `answer-undelivered` append → a remote id is hung on a local project.
    expect(answer).toEqual({
      ok: false,
      code: 'steward_unreachable',
      delivered: false,
      reason: 'unreachable'
    })
    expect(getLedgerMock).not.toHaveBeenCalled()
  })

  it('forwards a control action to the named environment', async () => {
    const server = bridge({ id: '1', ok: true, result: {}, _meta: {} })
    installStewardDesktopRpcBridge(server)
    const answer = await controlOnce('env-2', { action: 'pause-global', until: 123 })
    expect(answer).toEqual({ ok: true })
    // Mutation: send the local control path instead of the RPC → the pause lands on this machine,
    // on a steward that is not the one the pane names.
    expect(server.call).toHaveBeenCalledWith('env-2', 'steward.control', {
      action: 'pause-global',
      until: 123
    })
    installStewardDesktopRpcBridge(null)
  })

  it('words a wordable control refusal, and leaves the rest to the delivered split', async () => {
    const forbidden = bridge({
      id: '1',
      ok: false,
      error: { code: 'forbidden', message: 'no steward grant' },
      _meta: {}
    })
    installStewardDesktopRpcBridge(forbidden)
    const refused = await controlOnce('env-2', { action: 'pause-global', until: 123 })
    // Mutation: drop the reason → the pane can only say "did not arrive" for a refusal the host
    // already gave a name to, and retrying looks reasonable.
    expect(refused).toEqual({ ok: false, code: 'forbidden', delivered: true, reason: 'forbidden' })
    const gone = bridge({
      id: '1',
      ok: false,
      error: { code: 'steward_unknown_ref', message: 'gone' },
      _meta: {}
    })
    installStewardDesktopRpcBridge(gone)
    const other = await controlOnce('env-2', { action: 'pause-global', until: 123 })
    // A refusal with no failure reason keeps `delivered` as the only signal the view can word.
    expect(other).toEqual({ ok: false, code: 'steward_unknown_ref', delivered: true })
    installStewardDesktopRpcBridge(null)
  })

  it('refuses a control action it does not know, before touching the socket', async () => {
    const server = bridge({ id: '1', ok: true, result: {}, _meta: {} })
    installStewardDesktopRpcBridge(server)
    const handler = handleHandlers.get('steward:remote:control')
    if (handler === undefined) {
      throw new Error('steward:remote:control was not registered')
    }
    // Mutation: forward any action name → a typo (or a caller's mistake) reaches the host's switch.
    expect(await handler({}, { environmentId: 'env-1', arg: { action: 'reboot-now' } })).toEqual({
      ok: false,
      code: 'invalid_argument',
      delivered: false
    })
    expect(await handler({}, { arg: { action: 'resume-global' } })).toEqual({
      ok: false,
      code: 'steward_unknown_environment',
      delivered: false,
      reason: 'unknown-environment'
    })
    // Neither refusal reached the socket.
    expect(server.call).not.toHaveBeenCalled()
    installStewardDesktopRpcBridge(null)
  })
})

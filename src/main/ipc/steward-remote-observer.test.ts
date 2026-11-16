/**
 * The desktop's observer channels (M4 §6.2 C-M4-6 item 4, §6.4): a read that cannot reach orcad says
 * so instead of showing an empty list, and an undeliverable answer becomes a visible
 * `answer-undelivered` record rather than a silent drop.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getLedgerMock, handleHandlers, makeLedger } from './steward-test-support'
import {
  answerOnce,
  installStewardDesktopRpcBridge,
  readOnce,
  registerStewardObserverHandlers,
  type StewardDesktopRpcBridge
} from './steward-remote-observer'

// Every case starts from the registered channels: the harness's own pre-test reset clears the map
// after module evaluation, so registration has to happen per test rather than once at import.
beforeEach(() => {
  getLedgerMock.mockReset()
  registerStewardObserverHandlers()
})

function bridge(response: unknown): StewardDesktopRpcBridge {
  return {
    callerScope: vi.fn(() => ({
      kind: 'runtime-paired' as const,
      grants: ['steward-read' as const]
    })),
    call: vi.fn(async () => response as Awaited<ReturnType<StewardDesktopRpcBridge['call']>>)
  }
}

describe('steward remote observer', () => {
  it('reports a read as unreachable when there is no bridge at all', async () => {
    installStewardDesktopRpcBridge(null)
    // Mutation: return `{ reachable: true, result: { rows: [] } }` on a missing bridge — an empty
    // list that looks authoritative.
    expect(await readOnce('steward.read.projects', {})).toEqual({
      reachable: false,
      reason: 'unreachable'
    })
  })

  it('reports a refused or throwing call as unreachable', async () => {
    const refused = bridge({
      id: '1',
      ok: false,
      error: { code: 'steward_unavailable', message: 'x' },
      _meta: {}
    })
    installStewardDesktopRpcBridge(refused)
    expect((await readOnce('steward.read.projects', {})).reachable).toBe(false)
    const broken: StewardDesktopRpcBridge = {
      callerScope: () => ({ kind: 'runtime-paired', grants: ['steward-read'] }),
      call: async () => {
        throw new Error('socket closed')
      }
    }
    installStewardDesktopRpcBridge(broken)
    expect((await readOnce('steward.read.projects', {})).reachable).toBe(false)
    installStewardDesktopRpcBridge(null)
  })

  it('passes a successful read through unchanged', async () => {
    const ok = bridge({ id: '1', ok: true, result: { ledgerMaxUpdatedAt: 9, rows: [] }, _meta: {} })
    installStewardDesktopRpcBridge(ok)
    const answer = await readOnce('steward.read.projects', { sinceAt: 3 })
    expect(answer).toEqual({ reachable: true, result: { ledgerMaxUpdatedAt: 9, rows: [] } })
    expect(ok.call).toHaveBeenCalledWith('steward.read.projects', { sinceAt: 3 }, expect.anything())
    installStewardDesktopRpcBridge(null)
  })

  it('the IPC read refuses a method the observer never exposes', async () => {
    installStewardDesktopRpcBridge(bridge({ id: '1', ok: true, result: {}, _meta: {} }))
    const handler = handleHandlers.get('steward:remote:read')
    if (handler === undefined) {
      throw new Error('steward:remote:read was not registered')
    }
    // Mutation: forward any method name → the call lands on `steward.control`.
    expect(await handler({}, { method: 'steward.control', params: {} })).toEqual({
      reachable: false,
      reason: 'unreachable'
    })
    installStewardDesktopRpcBridge(null)
  })

  it('an answer that cannot be delivered is recorded, not dropped', async () => {
    installStewardDesktopRpcBridge(null)
    const ledger = makeLedger({ appendProjectEventOnce: vi.fn(() => true) })
    getLedgerMock.mockReturnValue(ledger)
    const answer = await answerOnce({ action: 'acknowledge', targetId: 'event:12' })
    expect(answer).toEqual({ ok: false, code: 'steward_unreachable', delivered: false })
    const handler = handleHandlers.get('steward:remote:answer')
    if (handler === undefined) {
      throw new Error('steward:remote:answer was not registered')
    }
    await handler({}, { action: 'acknowledge', targetId: 'event:12' })
    // Mutation: drop `recordUndelivered` → nothing is appended and the click leaves no trace.
    expect(ledger.appendProjectEventOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'project-1',
        payload: expect.stringContaining('answer-undelivered')
      })
    )
  })
})

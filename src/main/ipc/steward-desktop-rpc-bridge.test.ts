/**
 * The production dialer (M4 §6.4): an environment id that this profile does not know is answered
 * before any socket work, so "unknown environment" can never be confused with a dead host.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  environments: [] as { id: string; name: string }[],
  calls: [] as { selector: string; method: string; params: unknown; timeoutMs?: number }[],
  response: { id: '1', ok: true as const, result: {}, _meta: { runtimeId: 'rt-1' } }
}))

vi.mock('../../shared/remote-runtime/host-store/runtime-environment-store', () => ({
  listEnvironments: () => state.environments
}))
vi.mock('./runtime-environments/runtime-environment-transport-routing', () => ({
  callRuntimeEnvironment: (
    _userDataPath: string,
    selector: string,
    method: string,
    params: unknown,
    timeoutMs?: number
  ) => {
    state.calls.push({
      selector,
      method,
      params,
      ...(timeoutMs === undefined ? {} : { timeoutMs })
    })
    return Promise.resolve(state.response)
  }
}))

import { createDesktopStewardRpcBridge } from './steward-desktop-rpc-bridge'

beforeEach(() => {
  state.environments = [{ id: 'env-1', name: 'Build box' }]
  state.calls = []
})

describe('the desktop steward rpc bridge', () => {
  it('dials the named environment over its paired runtime connection', async () => {
    const bridge = createDesktopStewardRpcBridge('/data')
    const answer = await bridge.call('env-1', 'steward.read.summary', {})
    expect(answer).toEqual(state.response)
    expect(state.calls).toEqual([
      { selector: 'env-1', method: 'steward.read.summary', params: {}, timeoutMs: 8_000 }
    ])
  })

  it('answers an environment this profile does not know before touching the socket', async () => {
    const bridge = createDesktopStewardRpcBridge('/data')
    // Mutation: call `callRuntimeEnvironment` with any selector → an unknown id throws there and the
    // view cannot tell it from a dead host.
    const answer = await bridge.call('env-999', 'steward.read.summary', {})
    expect(state.calls).toEqual([])
    expect(answer.ok).toBe(false)
    expect(!answer.ok && answer.error.code).toBe('steward_unknown_environment')
  })
})

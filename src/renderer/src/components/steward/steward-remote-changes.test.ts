// @vitest-environment happy-dom
/**
 * The change-feed client (§6.4): it subscribes to the environment it is given, forwards frames, and
 * turns "this host cannot stream" into the same answer as a broken transport — poll instead.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { subscribeStewardChanges } from './steward-remote-changes'

const rpc = vi.hoisted(() => ({ subscribeRuntimeRpc: vi.fn() }))

vi.mock('@/runtime/runtime-rpc-subscribe', () => ({
  subscribeRuntimeRpc: rpc.subscribeRuntimeRpc
}))

type Handlers = {
  onEvent: (result: unknown) => void
  onError: (error: unknown) => void
  onClose: () => void
}

function handlersOf(call: number): Handlers {
  return rpc.subscribeRuntimeRpc.mock.calls[call][3] as Handlers
}

function feed(): { changes: number; unavailable: number; change: () => void; down: () => void } {
  const counts = { changes: 0, unavailable: 0 }
  return {
    get changes() {
      return counts.changes
    },
    get unavailable() {
      return counts.unavailable
    },
    change: () => {
      counts.changes += 1
    },
    down: () => {
      counts.unavailable += 1
    }
  }
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('the remote change feed client', () => {
  it('subscribes to the environment it was given and forwards each frame', async () => {
    const unsubscribe = vi.fn()
    rpc.subscribeRuntimeRpc.mockResolvedValue({ unsubscribe })
    const state = feed()
    const stop = await subscribeStewardChanges('env-7', {
      onChange: state.change,
      onUnavailable: state.down
    })

    // Mutation: subscribe with another selector, or to another method → this assertion changes.
    expect(rpc.subscribeRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'environment', environmentId: 'env-7' },
      'steward.subscribeChanges',
      null,
      expect.anything()
    )
    handlersOf(0).onEvent({ scope: 'run', projectRef: null })
    // Mutation: drop the frame forwarding → the count stays 0 and the pane never re-reads.
    expect(state.changes).toBe(1)
    expect(state.unavailable).toBe(0)

    stop()
    // Mutation: return a no-op instead of the handle's unsubscribe → the listener outlives the pane.
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('reports an error frame or a closed stream as unavailable, not as a change', async () => {
    rpc.subscribeRuntimeRpc.mockResolvedValue({ unsubscribe: vi.fn() })
    const state = feed()
    await subscribeStewardChanges('env-7', {
      onChange: state.change,
      onUnavailable: state.down
    })
    handlersOf(0).onError({ code: 'steward_unavailable', message: 'no feed here' })
    handlersOf(0).onClose()
    // Mutation: treat either as a change → `changes` grows and the fallback never starts.
    expect(state.unavailable).toBe(2)
    expect(state.changes).toBe(0)
  })

  it('reports a transport that throws before any frame, and still resolves to a safe stop', async () => {
    rpc.subscribeRuntimeRpc.mockRejectedValue(new TypeError('no runtimeEnvironments here'))
    const state = feed()
    const stop = await subscribeStewardChanges('env-7', {
      onChange: state.change,
      onUnavailable: state.down
    })
    // Mutation: let the rejection escape → the caller's await throws and the pane never polls.
    expect(state.unavailable).toBe(1)
    expect(() => stop()).not.toThrow()
  })
})

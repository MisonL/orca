/**
 * The steward RPC methods (M4 design §6.4 C-M4-18): who may call which, and what a refused call
 * answers with. Every case names the mutation that reddens it.
 *
 * The matrix is run through the real dispatcher with caller scopes built the way a paired device
 * builds them: `callerScopeOf` on a registry row whose grants were persisted and read back — not a
 * hand-made `{ grants: [...] }` literal, which would pass even if pairing dropped the grant on save.
 * The change feed is dispatched through the streaming path, which is the only one that carries it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OrcaRuntimeService } from '../orca-runtime'
import type { RpcRequest, RpcResponse } from './core'
import { RpcDispatcher } from './dispatcher'
import type { RpcCallerScope } from './rpc-caller-scope'
import { callerScopeOf } from '../device-principal'
import { DeviceRegistry } from '../device-registry'
import {
  installStewardRemoteGateway,
  STEWARD_REMOTE_METHODS,
  STEWARD_RPC_ERROR_CODES,
  type StewardRemoteCaller,
  type StewardRemoteGateway
} from './steward-read-rpc'
import type {
  StewardRemoteChange,
  StewardRemoteControlArg,
  StewardRemoteHumanActionArg
} from '../../../shared/steward-remote-types'

const READ_METHODS = [
  'steward.read.summary',
  'steward.read.projects',
  'steward.read.decisions',
  'steward.read.outcomes'
] as const
const ALL_STEWARD_METHODS = [...READ_METHODS, 'steward.humanAction', 'steward.control']
/** The one method that only the streaming path carries; the unary dispatcher refuses it. */
const FEED_METHOD = 'steward.subscribeChanges'

const TARGET = 'event:42'
const PROJECT_REF = `ref-${'a'.repeat(30)}`
// Pause expiry is judged against the server's real clock; fixed epochs on each side keep the
// fixtures deterministic.
const ACTIVE_PAUSE_UNTIL = 4_102_444_800_000
const EXPIRED_PAUSE_UNTIL = 1_000_000_000_000

type Recorded = {
  calls: string[]
  callers: StewardRemoteCaller[]
  changeListeners: ((change: StewardRemoteChange) => void)[]
  changeStops: number
}

function gateway(recorded: Recorded): StewardRemoteGateway {
  const empty = { ledgerMaxUpdatedAt: 0, rows: [] }
  return {
    summary: () => {
      recorded.calls.push('summary')
      return {
        ledgerMaxUpdatedAt: 0,
        projects: 0,
        openRuns: 0,
        pendingDecisions: 0,
        pendingCards: 0
      }
    },
    projects: () => {
      recorded.calls.push('projects')
      return empty
    },
    decisions: () => {
      recorded.calls.push('decisions')
      return empty
    },
    outcomes: () => {
      recorded.calls.push('outcomes')
      return empty
    },
    subscribeChanges: (listener: (change: StewardRemoteChange) => void) => {
      recorded.calls.push('subscribeChanges')
      recorded.changeListeners.push(listener)
      return () => {
        recorded.changeStops += 1
      }
    },
    humanAction: async (arg: StewardRemoteHumanActionArg, caller: StewardRemoteCaller) => {
      recorded.calls.push(`humanAction:${arg.targetId}`)
      recorded.callers.push(caller)
      return { ok: true }
    },
    control: (arg: StewardRemoteControlArg, caller: StewardRemoteCaller) => {
      recorded.calls.push(`control:${arg.action}`)
      recorded.callers.push(caller)
      if (arg.action === 'pause-project' && arg.projectRef !== PROJECT_REF) {
        return {
          ok: false,
          code: STEWARD_RPC_ERROR_CODES.unknownRef,
          message: 'unknown ref'
        }
      }
      return { ok: true }
    }
  }
}

function request(method: string, params?: unknown): RpcRequest {
  return { id: `req-${method}`, authToken: 'unused', method, params }
}

async function dispatchAs(
  scope: RpcCallerScope | undefined,
  method: string,
  params?: unknown
): Promise<RpcResponse> {
  const dispatcher = new RpcDispatcher({
    runtime: new OrcaRuntimeService(),
    methods: STEWARD_REMOTE_METHODS,
    ...(scope === undefined ? {} : { callerScope: scope })
  })
  return dispatcher.dispatch(request(method, params))
}

/** The streaming dispatcher, built the same way; the feed is only carried by this path. */
function streamDispatcher(scope: RpcCallerScope | undefined): RpcDispatcher {
  return new RpcDispatcher({
    runtime: new OrcaRuntimeService(),
    methods: STEWARD_REMOTE_METHODS,
    ...(scope === undefined ? {} : { callerScope: scope })
  })
}

/** The frames a streaming dispatch wrote, parsed as the client would read them. */
function framedReply(): { frames: RpcResponse[]; reply: (response: string) => void } {
  const frames: RpcResponse[] = []
  return {
    frames,
    reply: (response: string) => frames.push(JSON.parse(response) as RpcResponse)
  }
}

async function untilHeld(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  if (!predicate()) {
    throw new Error('the awaited condition never held')
  }
}

function errorCode(response: RpcResponse): string | null {
  return response.ok ? null : response.error.code
}

const directories: string[] = []
let recorded: Recorded

beforeEach(() => {
  recorded = { calls: [], callers: [], changeListeners: [], changeStops: 0 }
  installStewardRemoteGateway(gateway(recorded))
})

afterEach(() => {
  installStewardRemoteGateway(null)
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/**
 * A pairing that persisted `grants` and came back from disk. This is the caller a real paired device
 * is dispatched as, which is the point: the grant must survive the write/read round trip.
 */
function pairedWith(grants: readonly string[]): RpcCallerScope {
  const directory = mkdtempSync(join(tmpdir(), 'steward-pairing-'))
  directories.push(directory)
  const name = `device-${grants.join('+') || 'none'}`
  // What a completed pairing leaves behind: a saved, non-pending runtime device with these grants.
  new DeviceRegistry(directory).addDevice(name, 'runtime', 'this-computer', grants as never)
  // Read back from disk — the row the next launch would authenticate against.
  const reloaded = new DeviceRegistry(directory)
  const device = reloaded.listDevices().find((entry) => entry.name === name)
  if (device === undefined) {
    throw new Error('the paired device did not survive the registry round trip')
  }
  return callerScopeOf(device)
}

describe('the steward scope matrix (design §6.4)', () => {
  it.each([
    ['steward-read', 200, 403, 403],
    ['steward-answer', 403, 200, 403],
    ['steward-admin', 403, 403, 200]
  ] as const)(
    '%s grants exactly one column of the matrix',
    async (grant, read, answer, control) => {
      const scope = pairedWith([grant])
      for (const method of READ_METHODS) {
        // Mutation: drop the permission from any read method → its expected 200 becomes 403 here.
        expect(errorCode(await dispatchAs(scope, method))).toBe(read === 200 ? null : 'forbidden')
      }
      // Mutation: make `denyRpcMethodForCaller` treat one steward scope as implying another → the
      // 403 cells become 200.
      expect(
        errorCode(
          await dispatchAs(scope, 'steward.humanAction', {
            action: 'acknowledge',
            targetId: TARGET
          })
        )
      ).toBe(answer === 200 ? null : 'forbidden')
      expect(
        errorCode(await dispatchAs(scope, 'steward.control', { action: 'resume-global' }))
      ).toBe(control === 200 ? null : 'forbidden')
    }
  )

  it('an ungranted paired client gets none of the six', async () => {
    const scope = pairedWith([])
    for (const method of ALL_STEWARD_METHODS) {
      expect(errorCode(await dispatchAs(scope, method))).toBe('forbidden')
    }
  })

  it('a phone gets none of the six, whatever its device row says', async () => {
    // Mutation: add a steward method to the mobile allowlist → the first cell answers something
    // other than `method_not_available`/`forbidden`.
    for (const method of ALL_STEWARD_METHODS) {
      const response = await dispatchAs({ kind: 'mobile' }, method)
      expect(errorCode(response)).toMatch(/forbidden|not available/)
    }
  })

  it('the owner process is allowed everything, without a pairing', async () => {
    for (const method of READ_METHODS) {
      expect(errorCode(await dispatchAs(undefined, method))).toBeNull()
    }
    expect(
      errorCode(await dispatchAs(undefined, 'steward.control', { action: 'resume-global' }))
    ).toBeNull()
  })

  it('records the paired device as the auditor, never a value from params', async () => {
    // The device id comes from the transport's pinned device (`pairedDeviceId`), which is what the
    // WebSocket admission stamps from the authenticated credential; params cannot name it.
    const dispatcher = new RpcDispatcher({
      runtime: new OrcaRuntimeService(),
      methods: STEWARD_REMOTE_METHODS,
      callerScope: pairedWith(['steward-admin'])
    })
    await dispatcher.dispatch(
      request('steward.control', {
        action: 'resume-global',
        who: 'somebody-else',
        deviceId: 'spoof'
      }),
      { pairedDeviceId: 'device-from-the-credential' }
    )
    // Mutation: read `who`/`deviceId` from params → the recorded caller below changes.
    expect(recorded.callers.at(-1)).toEqual({
      kind: 'paired-device',
      deviceId: 'device-from-the-credential'
    })
  })
})

describe('the steward method boundary', () => {
  it('refuses every method with steward_unavailable until a gateway is installed', async () => {
    installStewardRemoteGateway(null)
    for (const method of READ_METHODS) {
      expect(errorCode(await dispatchAs(undefined, method))).toBe(
        STEWARD_RPC_ERROR_CODES.unavailable
      )
    }
    // Mutation: fall back to an empty success — this answers 200 and the assertion goes red.
    expect(
      errorCode(
        await dispatchAs(undefined, 'steward.humanAction', {
          action: 'acknowledge',
          targetId: TARGET
        })
      )
    ).toBe(STEWARD_RPC_ERROR_CODES.unavailable)
  })

  it.each([
    ['a targetId that is not a card', { action: 'acknowledge', targetId: 'decision:7' }],
    ['a decisionId instead of a card', { action: 'acknowledge', targetId: TARGET, decisionId: 7 }],
    ['an action outside the seven', { action: 'delete-everything', targetId: TARGET }],
    [
      'feedback over 2 KB',
      { action: 'redo-output', targetId: TARGET, feedback: 'x'.repeat(2_049) }
    ],
    ['a non-string feedback', { action: 'redo-output', targetId: TARGET, feedback: 42 }]
  ])('refuses %s', async (_label, params) => {
    // Mutation: delete the corresponding check in `humanActionParam` → the call reaches the gateway
    // (recorded.calls becomes non-empty) and answers 200.
    const response = await dispatchAs(undefined, 'steward.humanAction', params)
    expect(errorCode(response)).toBe('invalid_argument')
    expect(recorded.calls).toEqual([])
  })

  it('accepts feedback at exactly the 2 KB limit', async () => {
    const response = await dispatchAs(undefined, 'steward.humanAction', {
      action: 'redo-output',
      targetId: TARGET,
      feedback: 'x'.repeat(2_048)
    })
    expect(errorCode(response)).toBeNull()
  })

  it.each([
    [
      'a raw projectId where a ref belongs',
      { action: 'pause-project', projectRef: 'project:r::/Users/x', until: ACTIVE_PAUSE_UNTIL }
    ],
    ['an expired pause', { action: 'pause-global', until: EXPIRED_PAUSE_UNTIL }],
    ['a missing until', { action: 'pause-project', projectRef: PROJECT_REF }],
    ['an unknown action', { action: 'delete-project', projectRef: PROJECT_REF }]
  ])('refuses control with %s', async (_label, params) => {
    // Mutation: trust `projectRef` as an id → the raw-path case reaches the gateway.
    expect(errorCode(await dispatchAs(undefined, 'steward.control', params))).toBe(
      'invalid_argument'
    )
    expect(recorded.calls).toEqual([])
  })

  it('passes a gateway refusal through with its own code', async () => {
    // Mutation: map every refusal to runtime_error → the expected code below changes.
    const response = await dispatchAs(undefined, 'steward.control', {
      action: 'pause-project',
      projectRef: `ref-${'b'.repeat(30)}`,
      until: ACTIVE_PAUSE_UNTIL
    })
    expect(errorCode(response)).toBe(STEWARD_RPC_ERROR_CODES.unknownRef)
  })
})

describe('the steward change feed (streaming)', () => {
  it('forwards each ledger change and ends when the connection goes away', async () => {
    const { frames, reply } = framedReply()
    const controller = new AbortController()
    const done = streamDispatcher(undefined).dispatchStreaming(request(FEED_METHOD), reply, {
      signal: controller.signal
    })
    await untilHeld(() => recorded.changeListeners.length === 1)
    // Mutation: forward the raw projectId instead of the gateway's ref frame → this frame changes.
    recorded.changeListeners[0]({ scope: 'run', projectRef: null })
    await untilHeld(() => frames.length === 1)
    expect(frames[0]).toMatchObject({ ok: true, result: { scope: 'run', projectRef: null } })
    // Mutation: never call the unsubscribe → `changeStops` stays 0 after the client leaves.
    controller.abort()
    await done
    expect(recorded.changeStops).toBe(1)
    // Mutation: skip the end frame → the client waits for a stream that already finished.
    expect(frames.at(-1)).toMatchObject({ ok: true, result: { type: 'end' } })
  })

  it('is refused without steward-read, and a phone gets nothing', async () => {
    for (const scope of [pairedWith([]), { kind: 'mobile' } as RpcCallerScope]) {
      const { frames, reply } = framedReply()
      await streamDispatcher(scope).dispatchStreaming(request(FEED_METHOD), reply, {
        signal: new AbortController().signal
      })
      // Mutation: grant the feed to steward-answer or to mobile → the first frame becomes ok.
      expect(errorCode(frames[0])).toMatch(/forbidden|not available/)
      expect(recorded.changeListeners).toEqual([])
    }
  })

  it('is allowed to the read grant alone, without steward-answer', async () => {
    const { frames, reply } = framedReply()
    const controller = new AbortController()
    const done = streamDispatcher(pairedWith(['steward-read'])).dispatchStreaming(
      request(FEED_METHOD),
      reply,
      { signal: controller.signal }
    )
    await untilHeld(() => recorded.changeListeners.length === 1)
    controller.abort()
    await done
    // Mutation: require a stronger grant on the feed → the refusal below opens the stream as a
    // forbidden frame, and `changeListeners` stays empty.
    expect(frames.every((frame) => frame.ok)).toBe(true)
  })

  it('refuses a feed that could never be cancelled', async () => {
    const { frames, reply } = framedReply()
    // No signal: the dispatcher could not tell this client had gone, so the listener would be immortal.
    await streamDispatcher(undefined).dispatchStreaming(request(FEED_METHOD), reply)
    expect(errorCode(frames[0])).toBe(STEWARD_RPC_ERROR_CODES.refused)
    expect(recorded.changeListeners).toEqual([])
  })

  it('answers steward_unavailable for the feed until a gateway is installed', async () => {
    installStewardRemoteGateway(null)
    const { frames, reply } = framedReply()
    await streamDispatcher(undefined).dispatchStreaming(request(FEED_METHOD), reply, {
      signal: new AbortController().signal
    })
    expect(errorCode(frames[0])).toBe(STEWARD_RPC_ERROR_CODES.unavailable)
  })
})

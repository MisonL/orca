/**
 * The steward's RPC surface (M4 design §6.2 C-M4-6, §6.4 C-M4-18, §8.2 C-M4-23).
 *
 * Seven methods, no others: four reads, the change feed the remote pane listens on, and the two
 * writes the design allows — answering a card and controlling pause. The desktop in daemon mode is an
 * observer and answers through `steward.humanAction` exactly like a paired client; a desktop that
 * owns the router writes its own ledger through IPC and never calls these.
 *
 * The gateway is injected rather than imported so this module stays out of the runtime's dependency
 * graph: `runtime/rpc/methods/index.ts` is shared by orcad and the desktop, and the steward's ledger
 * stack must not be pulled into a process that has none. orcad installs the gateway during startup;
 * until it does, every steward method answers `steward_unavailable` instead of failing to dispatch.
 * The change feed follows the same rule: its listener comes from the gateway, so the notifier module
 * stays on the steward side of that line.
 *
 * Params are validated here, by hand, with the care a schema would give them: this is a network
 * boundary, and a ref that is not a ref, a `targetId` that is not `event:\d+`, or over-long feedback
 * must be refused before anything reaches the ledger. The dispatcher turns a thrown
 * `InvalidArgumentError` into `invalid_argument`; a gateway refusal is thrown as an `RpcRefusal` the
 * generic mapper passes through with its own code (`mapRuntimeError` keeps an error's `code` when it
 * has one, so the codes below reach the client verbatim).
 */
import { defineMethod, defineStreamingMethod, InvalidArgumentError, type RpcContext } from './core'
import { resolveRpcCallerIdentity } from './rpc-caller-identity'
import {
  StewardRemoteControlParams,
  StewardRemoteHumanActionParams,
  StewardRemoteReadParams,
  type StewardRemoteControlParamsType,
  type StewardRemoteHumanActionParamsType
} from '../../../shared/rpc-contract/steward-remote-params'
import type {
  StewardRemoteChange,
  StewardRemoteControlArg,
  StewardRemoteHumanActionArg,
  StewardRemoteProject,
  StewardRemoteReadArg,
  StewardRemoteReadResult
} from '../../../shared/steward-remote-types'

export { STEWARD_REMOTE_FEEDBACK_MAX } from '../../../shared/rpc-contract/steward-remote-params'

/** The codes a steward RPC answers with, besides `invalid_argument` and transport failures. */
export const STEWARD_RPC_ERROR_CODES = {
  unavailable: 'steward_unavailable',
  unknownRef: 'steward_unknown_ref',
  notOwner: 'steward_not_owner',
  routerUnavailable: 'steward_router_unavailable',
  refused: 'steward_action_refused'
} as const

export type StewardRefusal = {
  ok: false
  code: (typeof STEWARD_RPC_ERROR_CODES)[keyof typeof STEWARD_RPC_ERROR_CODES]
  message: string
}

export type StewardRemoteGateway = {
  summary(sinceAt: number): { ledgerMaxUpdatedAt: number } & Record<string, unknown>
  projects(arg: StewardRemoteReadArg): StewardRemoteReadResult<StewardRemoteProject>
  decisions(arg: StewardRemoteReadArg): StewardRemoteReadResult<unknown>
  outcomes(arg: StewardRemoteReadArg): StewardRemoteReadResult<unknown>
  /**
   * The host's own ledger changes, as the frames `steward.subscribeChanges` forwards. Returns the
   * unsubscribe; the streaming method calls it when the client's connection goes away.
   */
  subscribeChanges(listener: (change: StewardRemoteChange) => void): () => void
  humanAction(
    arg: StewardRemoteHumanActionArg,
    caller: StewardRemoteCaller
  ): Promise<{ ok: true } | StewardRefusal>
  control(arg: StewardRemoteControlArg, caller: StewardRemoteCaller): { ok: true } | StewardRefusal
}

/**
 * Who asked, as the transport proved it — never from params. The two writes record it in their audit
 * event (§8.2: `who` = the paired device id), which is the only reason it crosses into the gateway.
 */
export type StewardRemoteCaller = { deviceId: string | null; kind: 'paired-device' | 'local' }

let installed: StewardRemoteGateway | null = null

/** orcad installs the real gateway once its ledger and lease are up; tests install a double. */
export function installStewardRemoteGateway(gateway: StewardRemoteGateway | null): void {
  installed = gateway
}

export function stewardRemoteGateway(): StewardRemoteGateway | null {
  return installed
}

/** A refusal that reaches the client with its own code rather than as a generic internal error. */
export class StewardRpcError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'StewardRpcError'
  }
}

function gatewayOrRefuse(): StewardRemoteGateway {
  if (installed === null) {
    throw new StewardRpcError(
      STEWARD_RPC_ERROR_CODES.unavailable,
      'This host is not running the steward; steward reads and answers are unavailable here'
    )
  }
  return installed
}

function answer<T>(result: T | StewardRefusal): T {
  if (typeof result === 'object' && result !== null && 'ok' in result && result.ok === false) {
    throw new StewardRpcError(result.code, result.message)
  }
  return result as T
}

/**
 * What the schema cannot say: `limit` must be inside the range the projection will honour, so a
 * client asking for a million rows is refused rather than silently truncated.
 */
function readArg(value: StewardRemoteReadArg): StewardRemoteReadArg {
  if (value.limit !== undefined && value.limit > 500) {
    throw new InvalidArgumentError('limit must be at most 500')
  }
  return value
}

/** `until` is an absolute epoch millisecond in the future: a pause that has already expired is a bug. */
function untilOf(value: number): number {
  if (value <= Date.now()) {
    throw new InvalidArgumentError('until must be a future epoch-millisecond timestamp')
  }
  return value
}

function controlParam(value: StewardRemoteControlParamsType): StewardRemoteControlArg {
  switch (value.action) {
    case 'pause-project':
      return { ...value, until: untilOf(value.until) }
    case 'resume-project':
    case 'resume-global':
      return value
    case 'pause-global':
      return { ...value, until: untilOf(value.until) }
  }
}

/**
 * The card-as-handle rule, which is not a shape: a decision id in params is refused here. It checks
 * the request's own params because the schema strips unknown keys — the refusal has to see what the
 * client actually sent. `ctx.requestParams` carries them from the dispatcher.
 */
function humanActionParam(
  value: StewardRemoteHumanActionParamsType,
  ctx: RpcContext
): StewardRemoteHumanActionArg {
  const raw: unknown = ctx.requestParams
  if (typeof raw === 'object' && raw !== null && 'decisionId' in raw) {
    throw new InvalidArgumentError('decisionId is not accepted over RPC; the card id is the handle')
  }
  return value
}

/** Who asked, as the transport proved it — never from params (§8.2: `who` is the audit's device id). */
function callerOf(ctx: RpcContext): StewardRemoteCaller {
  const identity = resolveRpcCallerIdentity({
    caller: ctx.caller,
    pairedDeviceId: ctx.pairedDeviceId
  })
  return identity?.kind === 'paired-device'
    ? { deviceId: identity.deviceId, kind: 'paired-device' }
    : { deviceId: null, kind: 'local' }
}

const gate = <T>(work: (gateway: StewardRemoteGateway) => T): (() => T) => {
  return () => work(gatewayOrRefuse())
}

/** The frame that ends a stream; `emit` has no other way to say "finished" (see `orchestration.crewSubscribe`). */
const STREAM_END = { type: 'end' }

/**
 * `steward.subscribeChanges`: hold the connection open and forward each ledger change. The signal is
 * the only cancellation the dispatcher offers, and a listener that outlived its connection would
 * leak one per dead socket — so a dispatch that cannot be cancelled is refused rather than served
 * forever.
 */
function streamChanges(ctx: RpcContext, emit: (result: unknown) => void): Promise<void> {
  const gateway = gatewayOrRefuse()
  const signal = ctx.signal
  if (signal === undefined) {
    throw new StewardRpcError(
      STEWARD_RPC_ERROR_CODES.refused,
      'a change subscription needs a connection that can be cancelled'
    )
  }
  return new Promise<void>((resolve) => {
    const stop = gateway.subscribeChanges((change) => emit(change))
    const release = (): void => {
      stop()
      signal.removeEventListener('abort', release)
      emit(STREAM_END)
      resolve()
    }
    signal.addEventListener('abort', release, { once: true })
    if (signal.aborted) {
      release()
    }
  })
}

export const STEWARD_REMOTE_METHODS = [
  defineMethod({
    name: 'steward.read.summary',
    permission: 'steward-read',
    params: null,
    handler: (): unknown => gate((gateway) => gateway.summary(0))()
  }),
  defineMethod({
    name: 'steward.read.projects',
    permission: 'steward-read',
    params: StewardRemoteReadParams,
    handler: (params: StewardRemoteReadArg): unknown =>
      gate((gateway) => gateway.projects(readArg(params)))()
  }),
  defineMethod({
    name: 'steward.read.decisions',
    permission: 'steward-read',
    params: StewardRemoteReadParams,
    handler: (params: StewardRemoteReadArg): unknown =>
      gate((gateway) => gateway.decisions(readArg(params)))()
  }),
  defineMethod({
    name: 'steward.read.outcomes',
    permission: 'steward-read',
    params: StewardRemoteReadParams,
    handler: (params: StewardRemoteReadArg): unknown =>
      gate((gateway) => gateway.outcomes(readArg(params)))()
  }),
  // A read in every sense that matters: it carries no rows, only "read again", and the grant it
  // needs is the one that reads.
  defineStreamingMethod({
    name: 'steward.subscribeChanges',
    permission: 'steward-read',
    params: null,
    handler: (_params: void, ctx: RpcContext, emit: (result: unknown) => void): Promise<void> =>
      streamChanges(ctx, emit)
  }),
  defineMethod({
    name: 'steward.humanAction',
    permission: 'steward-answer',
    params: StewardRemoteHumanActionParams,
    handler: async (params, ctx: RpcContext): Promise<unknown> =>
      answer(await gatewayOrRefuse().humanAction(humanActionParam(params, ctx), callerOf(ctx)))
  }),
  defineMethod({
    name: 'steward.control',
    permission: 'steward-admin',
    params: StewardRemoteControlParams,
    handler: (params: StewardRemoteControlParamsType, ctx: RpcContext): unknown =>
      answer(gatewayOrRefuse().control(controlParam(params), callerOf(ctx)))
  })
]

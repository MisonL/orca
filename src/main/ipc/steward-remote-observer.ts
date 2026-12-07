/**
 * The desktop's remote-half of the steward view (M4 design §6.2 C-M4-6, §6.4): the window reads a
 * steward that lives on another machine, over that environment's paired runtime connection.
 *
 * Both channels are local-only `ipcMain`. The environment is chosen per call — this desktop always
 * runs its own steward (its own profile, its own ledger), so "which instance" can never be inferred
 * from the process; the view names it, and the bridge dials exactly that environment.
 *
 * - `steward:remote:read` asks for one of the four read projections. A call that cannot be made, or
 *   that the remote refused, says why: `unreachable`, `forbidden` (the paired device was never granted
 *   `steward-read`), `no-steward` (the host is reachable but runs no steward) or `unknown-environment`.
 *   The view renders each as its own sentence instead of an empty list.
 * - `steward:remote:answer` forwards one card answer over `steward.humanAction`. A non-delivery is
 *   reported to the caller (`delivered: false`) and **never** written to this machine's ledger: the
 *   remote card's id has no meaning here, so recording it locally would hang the note on an unrelated
 *   project.
 */
import { ipcMain } from 'electron'
import type { RpcResponse } from '../runtime/rpc/core'
import type {
  StewardRemoteControlArg,
  StewardRemoteProject,
  StewardRemoteReadArg
} from '../../shared/steward-remote-types'
import { isRemoteRef } from '../steward/ledger/store-remote-refs'
import type { StewardHumanActionArgs } from '../../shared/steward-view-types'

/** Why a remote steward call produced no answer. Each maps to its own sentence in the view. */
export type StewardRemoteFailureReason =
  | 'unreachable'
  | 'forbidden'
  | 'no-steward'
  | 'unknown-environment'

/** What this file needs from the desktop's runtime dialing; injected so tests need none. */
export type StewardDesktopRpcBridge = {
  /** Call one method on the named environment's runtime. Identity comes from that environment's pair. */
  call: (environmentId: string, method: string, params: unknown) => Promise<RpcResponse>
}

export type StewardRemoteReadChannel =
  | {
      reachable: false
      reason: StewardRemoteFailureReason
    }
  | {
      reachable: true
      result: Record<string, unknown>
    }

export type StewardRemoteAnswerChannel =
  | { ok: true }
  | {
      ok: false
      code: string
      /** `false` means the call never reached the instance; the view offers a retry. */
      delivered: boolean
      reason?: StewardRemoteFailureReason
    }

let bridge: StewardDesktopRpcBridge | null = null

export function installStewardDesktopRpcBridge(next: StewardDesktopRpcBridge | null): void {
  bridge = next
}

/** The four reads the desktop may ask a remote steward for; anything else is refused before the socket. */
const READ_METHODS: ReadonlySet<string> = new Set([
  'steward.read.summary',
  'steward.read.projects',
  'steward.read.decisions',
  'steward.read.outcomes'
])

/** The four control actions of §8.2 (C-M4-23); anything else is refused before the socket. */
const CONTROL_ACTIONS: ReadonlySet<string> = new Set([
  'pause-global',
  'resume-global',
  'pause-project',
  'resume-project'
])

/**
 * The control argument as the channel forwards it, or null for anything malformed. The host validates
 * again; this only keeps a typo or a bad shape off the socket.
 */
function narrowControlArg(value: unknown): StewardRemoteControlArg | null {
  if (typeof value !== 'object' || value === null || !('action' in value)) {
    return null
  }
  const { action } = value as { action: unknown }
  if (typeof action !== 'string' || !CONTROL_ACTIONS.has(action)) {
    return null
  }
  const untilOf = (): number | null => {
    const until = (value as { until?: unknown }).until
    return typeof until === 'number' && Number.isFinite(until) ? until : null
  }
  if (action === 'pause-global') {
    const until = untilOf()
    return until === null ? null : { action, until }
  }
  if (action === 'resume-global') {
    return { action }
  }
  const projectRef = (value as { projectRef?: unknown }).projectRef
  if (typeof projectRef !== 'string' || projectRef === '') {
    return null
  }
  if (action === 'pause-project') {
    const until = untilOf()
    return until === null ? null : { action, projectRef, until }
  }
  // The whitelist above leaves exactly one action here (`resume-project`); spelled literally so
  // the union narrows instead of widening the string.
  return { action: 'resume-project', projectRef }
}

/** RPC error codes that are not "unreachable": they answer with a reason the view can word. */
function reasonOfErrorCode(code: string): StewardRemoteFailureReason {
  if (code === 'forbidden') {
    return 'forbidden'
  }
  if (code === 'steward_unavailable') {
    return 'no-steward'
  }
  return code === 'steward_unknown_environment' ? 'unknown-environment' : 'unreachable'
}

export function registerStewardObserverHandlers(): void {
  ipcMain.handle(
    'steward:remote:read',
    async (
      _event,
      args?: {
        environmentId?: string
        method?: string
        params?: StewardRemoteReadArg
      }
    ): Promise<StewardRemoteReadChannel> => {
      const method = args?.method
      if (method === undefined || !READ_METHODS.has(method)) {
        return { reachable: false, reason: 'unreachable' }
      }
      if (args?.environmentId === undefined || args.environmentId === '') {
        return { reachable: false, reason: 'unknown-environment' }
      }
      return readOnce(args.environmentId, method, args.params ?? {})
    }
  )

  ipcMain.handle(
    'steward:remote:answer',
    async (
      _event,
      args?: StewardHumanActionArgs & { environmentId?: string }
    ): Promise<StewardRemoteAnswerChannel> => {
      if (args === undefined || typeof args.targetId !== 'string') {
        return { ok: false, code: 'invalid_argument', delivered: false }
      }
      if (args.environmentId === undefined || args.environmentId === '') {
        return {
          ok: false,
          code: 'steward_unknown_environment',
          delivered: false,
          reason: 'unknown-environment'
        }
      }
      return answerOnce(args.environmentId, {
        action: args.action,
        targetId: args.targetId,
        ...(args.feedback === undefined ? {} : { feedback: args.feedback })
      })
    }
  )

  ipcMain.handle(
    'steward:remote:control',
    async (
      _event,
      args?: { environmentId?: string; arg?: unknown }
    ): Promise<StewardRemoteAnswerChannel> => {
      const arg = narrowControlArg(args?.arg)
      if (arg === null) {
        return { ok: false, code: 'invalid_argument', delivered: false }
      }
      if (args?.environmentId === undefined || args.environmentId === '') {
        return {
          ok: false,
          code: 'steward_unknown_environment',
          delivered: false,
          reason: 'unknown-environment'
        }
      }
      return controlOnce(args.environmentId, arg)
    }
  )
}

/**
 * One read over the bridge, on the named environment. A refused or broken call is a reason — the
 * view's own sentences — rather than an exception the renderer has to interpret.
 */
export async function readOnce(
  environmentId: string,
  method: string,
  params: StewardRemoteReadArg
): Promise<StewardRemoteReadChannel> {
  if (bridge === null) {
    // No dialer was installed: nothing can be reached, but the environment itself may be fine.
    return { reachable: false, reason: 'unreachable' }
  }
  try {
    const response = await bridge.call(environmentId, method, params)
    if (!response.ok) {
      return { reachable: false, reason: reasonOfErrorCode(response.error.code) }
    }
    return { reachable: true, result: response.result as Record<string, unknown> }
  } catch {
    return { reachable: false, reason: 'unreachable' }
  }
}

/** Answer one card on the named environment. `delivered: false` means the call never reached it. */
export async function answerOnce(
  environmentId: string,
  args: StewardHumanActionArgs
): Promise<StewardRemoteAnswerChannel> {
  if (bridge === null) {
    return {
      ok: false,
      code: 'steward_unreachable',
      delivered: false,
      reason: 'unreachable'
    }
  }
  try {
    const response = await bridge.call(environmentId, 'steward.humanAction', {
      action: args.action,
      targetId: args.targetId,
      ...(args.feedback === undefined ? {} : { feedback: args.feedback })
    })
    return response.ok
      ? { ok: true }
      : {
          ok: false,
          code: response.error.code,
          // Same rule as `controlOnce`: a response carrying a refusal reached the instance; only
          // the transport's own code is a non-delivery.
          delivered: response.error.code !== 'steward_unreachable'
        }
  } catch {
    return { ok: false, code: 'steward_unreachable', delivered: false, reason: 'unreachable' }
  }
}

/**
 * Send one §8.2 control action to the named environment's steward. The pause/resume lands in that
 * host's ledger — never in this machine's, whose steward keeps running on its own.
 *
 * A refusal the failure reasons can word (`forbidden`, no steward, unknown environment) crosses as
 * `reason`; every other refusal keeps only the delivered/undelivered split, and the view words that
 * from `delivered` — the shape this channel has always had.
 */
export async function controlOnce(
  environmentId: string,
  arg: StewardRemoteControlArg
): Promise<StewardRemoteAnswerChannel> {
  if (bridge === null) {
    return { ok: false, code: 'steward_unreachable', delivered: false, reason: 'unreachable' }
  }
  try {
    const response = await bridge.call(environmentId, 'steward.control', arg)
    if (response.ok) {
      return { ok: true }
    }
    const reason = reasonOfErrorCode(response.error.code)
    // A response with any other code reached the instance and refused there; only the transport's
    // own code is a non-delivery. Conflating the two told the person to retry an action the host
    // had already declined.
    const delivered = response.error.code !== 'steward_unreachable'
    return {
      ok: false,
      code: response.error.code,
      delivered,
      // Word only the reasons the failure text has a sentence for; the pane words the rest from
      // `delivered`, and a made-up 'unreachable' here would call a refusal a dead host.
      ...(delivered && reason === 'unreachable' ? {} : { reason })
    }
  } catch {
    return { ok: false, code: 'steward_unreachable', delivered: false, reason: 'unreachable' }
  }
}

/** Whether a value is a project ref the reads hand out — the observer's only accepted identity. */
export function isStewardRemoteProjectRef(
  value: unknown
): value is StewardRemoteProject['projectRef'] {
  return isRemoteRef(value)
}

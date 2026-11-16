/**
 * The desktop's observer half (M4 design §6.2 C-M4-6, §6.4): in daemon shape the ledger belongs to
 * orcad, the desktop holds no router, and this file is how the window still sees and answers.
 *
 * Two channels, both local-only and both `ipcMain`:
 *
 * - `steward:remote:read` reads through the paired runtime connection (the same four projections a
 *   web client gets), never by opening the ledger file. When orcad is unreachable the answer says so
 *   (`reachable: false`), which the view renders as 「管家实例不可达」 instead of an empty list.
 * - `steward:remote:answer` forwards one card answer over `steward.humanAction`. An orcad that cannot
 *   be reached is **not** silently dropped: the click is recorded locally as an `answer-undelivered`
 *   event on the card's project (when a local ledger exists) and the view is told to say so, so the
 *   person can retry after the instance is back (C-M4-6 item 4).
 */
import { ipcMain } from 'electron'
import type { RpcResponse } from '../runtime/rpc/core'
import type { RpcCallerScope } from '../runtime/rpc/rpc-caller-scope'
import type { StewardRemoteReadArg } from '../../shared/steward-remote-types'
import type { StewardRemoteProject } from '../../shared/steward-remote-types'
import { isRemoteRef } from '../steward/ledger/store-remote-refs'
import type { StewardHumanActionArgs } from '../../shared/steward-view-types'
import { getLedger } from '../steward/ledger/ledger-singleton'
import { emitStewardChanged } from '../steward/ledger/change-notifier'

/** What this file needs from the desktop's own runtime connection; injected so tests need none. */
export type StewardDesktopRpcBridge = {
  /** The desktop's transport identity: it paired with orcad as a runtime client. */
  callerScope: () => RpcCallerScope
  call: (
    method: string,
    params: unknown,
    options: { callerScope: RpcCallerScope; pairedDeviceId?: string }
  ) => Promise<RpcResponse>
}

export type StewardRemoteReadChannel =
  | {
      reachable: false
      reason: 'unreachable'
    }
  | {
      reachable: true
      result: Record<string, unknown>
    }

export type StewardRemoteAnswerChannel =
  | { ok: true }
  | { ok: false; code: string; delivered: boolean }

let bridge: StewardDesktopRpcBridge | null = null

export function installStewardDesktopRpcBridge(next: StewardDesktopRpcBridge | null): void {
  bridge = next
}

/** The four reads the desktop may ask orcad for; anything else is refused before the socket. */
const READ_METHODS: ReadonlySet<string> = new Set([
  'steward.read.summary',
  'steward.read.projects',
  'steward.read.decisions',
  'steward.read.outcomes'
])

export function registerStewardObserverHandlers(): void {
  ipcMain.handle(
    'steward:remote:read',
    async (
      _event,
      args?: { method?: string; params?: StewardRemoteReadArg }
    ): Promise<StewardRemoteReadChannel> => {
      const method = args?.method
      if (method === undefined || !READ_METHODS.has(method)) {
        return { reachable: false, reason: 'unreachable' }
      }
      return readOnce(method, args?.params ?? {})
    }
  )

  ipcMain.handle(
    'steward:remote:answer',
    async (_event, args?: StewardHumanActionArgs): Promise<StewardRemoteAnswerChannel> => {
      if (args === undefined || typeof args.targetId !== 'string') {
        return { ok: false, code: 'invalid_argument', delivered: false }
      }
      const sent = await answerOnce({
        action: args.action,
        targetId: args.targetId,
        ...(args.feedback === undefined ? {} : { feedback: args.feedback })
      })
      if (!('ok' in sent && sent.ok) && !sent.delivered) {
        recordUndelivered(args)
      }
      return sent
    }
  )
}

/**
 * One read over the bridge. The connection is opened per call the same way the rest of the desktop's
 * runtime traffic is; a refused or broken call is `reachable: false` — the view's "unreachable"
 * state — rather than an exception the renderer has to interpret.
 */
export async function readOnce(
  method: string,
  params: StewardRemoteReadArg
): Promise<StewardRemoteReadChannel> {
  if (bridge === null) {
    return { reachable: false, reason: 'unreachable' }
  }
  try {
    const response = await bridgeCall(method, params)
    if (!response.ok) {
      return { reachable: false, reason: 'unreachable' }
    }
    return { reachable: true, result: response.result as Record<string, unknown> }
  } catch {
    return { reachable: false, reason: 'unreachable' }
  }
}

/** Answer one card through orcad. `delivered: false` means the call never reached an answer. */
export async function answerOnce(
  args: StewardHumanActionArgs
): Promise<StewardRemoteAnswerChannel> {
  if (bridge === null) {
    return { ok: false, code: 'steward_unreachable', delivered: false }
  }
  try {
    const response = await bridgeCall('steward.humanAction', {
      action: args.action,
      targetId: args.targetId,
      ...(args.feedback === undefined ? {} : { feedback: args.feedback })
    })
    return response.ok ? { ok: true } : { ok: false, code: response.error.code, delivered: true }
  } catch {
    return { ok: false, code: 'steward_unreachable', delivered: false }
  }
}

async function bridgeCall(method: string, params: unknown): Promise<RpcResponse> {
  const active = bridge
  if (active === null) {
    throw new Error('no desktop runtime bridge')
  }
  const scope = active.callerScope()
  return active.call(method, params, {
    callerScope: scope,
    ...(scope.kind === 'runtime-paired' && 'deviceId' in scope ? {} : {})
  })
}

/**
 * The click that could not be delivered (C-M4-6 item 4). It is a local record for the person's own
 * view — the card itself is untracked, since orcad owns it — and it never stands in for an answer.
 */
function recordUndelivered(args: StewardHumanActionArgs): void {
  const ledger = getLedger()
  if (ledger === null) {
    return
  }
  try {
    ledger.appendProjectEventOnce({
      projectId: projectOfTarget(ledger, args.targetId),
      kind: 'router-error',
      dedupeKey: null,
      payload: JSON.stringify({
        detail: 'answer-undelivered',
        action: args.action,
        targetId: args.targetId,
        at: Date.now()
      }),
      at: Date.now()
    })
    emitStewardChanged('decision', projectOfTarget(ledger, args.targetId))
  } catch (error) {
    console.error('[steward] could not record the undelivered answer:', error)
  }
}

/** The project a card belongs to, from the card row itself; a run target carries its project via the run. */
function projectOfTarget(
  ledger: NonNullable<ReturnType<typeof getLedger>>,
  targetId: string
): string {
  const match = /^event:(\d+)$/.exec(targetId)
  if (match === null) {
    return ''
  }
  return ledger.getProjectEvent(Number(match[1]))?.projectId ?? ''
}

/** Whether a value is a project ref the reads hand out — the observer's only accepted identity. */
export function isStewardRemoteProjectRef(
  value: unknown
): value is StewardRemoteProject['projectRef'] {
  return isRemoteRef(value)
}

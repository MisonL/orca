/**
 * The desktop's real dialer for a remote steward (M4 §6.4): the production counterpart of the
 * observer's injected bridge.
 *
 * A call names an environment the profile already knows, and goes out over that environment's paired
 * runtime connection. The steward's own `projectRef`/`targetId` are the only identities that cross;
 * this machine's ledger is never opened, which is the whole point of §6.4's "the desktop does not open
 * the ledger file" rule.
 *
 * An environment id that is not in the catalog is answered as `unknown-environment` **before** any
 * socket work: `callRuntimeEnvironment` resolves its selector by id or unique name, and an unknown
 * selector would otherwise be an exception indistinguishable from a dead host.
 */
import type { RpcResponse } from '../runtime/rpc/core'
import { listEnvironments } from '../../shared/remote-runtime/host-store/runtime-environment-store'
import { callRuntimeEnvironment } from './runtime-environments/runtime-environment-transport-routing'
import { installStewardDesktopRpcBridge } from './steward-remote-observer'

/** A steward read is a small projection; anything past this is a broken host, not a slow answer. */
const STEWARD_REMOTE_TIMEOUT_MS = 8_000

/** The bridge, over one profile's environment catalog. Exported so a test can drive it directly. */
export function createDesktopStewardRpcBridge(userDataPath: string): {
  call: (environmentId: string, method: string, params: unknown) => Promise<RpcResponse>
  isKnownEnvironment: (environmentId: string) => boolean
} {
  const isKnownEnvironment = (environmentId: string): boolean =>
    listEnvironments(userDataPath).some((environment) => environment.id === environmentId)
  return {
    isKnownEnvironment,
    call: (environmentId, method, params) => {
      if (!isKnownEnvironment(environmentId)) {
        // Shaped like an RPC refusal so the observer's one mapping handles it.
        return Promise.resolve({
          id: environmentId,
          ok: false,
          error: { code: 'steward_unknown_environment', message: 'not a known environment' },
          _meta: { runtimeId: '' }
        })
      }
      return callRuntimeEnvironment(
        userDataPath,
        environmentId,
        method,
        params,
        STEWARD_REMOTE_TIMEOUT_MS
      ) as Promise<RpcResponse>
    }
  }
}

/** Install the production bridge; called once, beside the other steward handler registration. */
export function installDesktopStewardRpcBridge(userDataPath: string): void {
  installStewardDesktopRpcBridge(createDesktopStewardRpcBridge(userDataPath))
}

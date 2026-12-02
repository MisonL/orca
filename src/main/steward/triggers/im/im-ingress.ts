/**
 * The IM connection lifecycle (M4 §5.3): read the configured connections, build one receiving
 * adapter per platform identity, and stop them together. The adapters own reconnect/backoff; this
 * module owns "one connection per (source, tenant, appId)" and a teardown that cannot leave half a
 * bot running.
 *
 * Stopping is not best-effort: every handle is attempted, failures are reported, and the handles a
 * failed stop left behind stay retryable by calling `stop()` again. Once stopping begins, incoming
 * deliveries are no longer forwarded — a connection that is slow to close must not keep dispatching
 * while the app is shutting down.
 */
import type {
  StewardImConnection,
  StewardImSettings
} from '../../../../shared/steward-settings-types'
import type { ImAdapter, ImAdapterHandle, ImIngressHandlers, SendOnlyImAdapter } from './im-types'

export type ImIngressInput = {
  settings: () => StewardImSettings | undefined
  /** Build one adapter from one connection; `null` means the connection cannot start. */
  adapterFor: (connection: StewardImConnection) => ImAdapter | null
  onEvent: ImIngressHandlers['onEvent']
  /** Rejected deliveries are recorded too; the adapter never has to drop one silently. */
  onRejected: ImIngressHandlers['onRejected']
}

export type ImIngressHandle = {
  /** Stop every connection; throws an AggregateError naming the handles that still need a retry. */
  stop(): Promise<void>
}

/**
 * A start that failed **and** could not close everything it had opened. The original start error and
 * the cleanup errors are both in `errors`; `retryStop()` retries only the handles still live, so a
 * failed cleanup is recoverable instead of leaking a running bot.
 */
export class ImIngressStartError extends AggregateError {
  constructor(
    errors: unknown[],
    readonly retryStop: () => Promise<void>
  ) {
    super(
      errors,
      'IM ingress failed to start, and cleaning up the connections that did start failed too'
    )
    this.name = 'ImIngressStartError'
  }
}

export async function startImIngress(input: ImIngressInput): Promise<ImIngressHandle> {
  const settings = input.settings()
  if (settings?.enabled !== true) {
    return noopHandle()
  }
  const seen = new Set<string>()
  const live: ImAdapterHandle[] = []
  let stopping = false
  const handlers: ImIngressHandlers = {
    onEvent: (event) => (stopping ? Promise.resolve('blocked' as const) : input.onEvent(event)),
    onRejected: (rejection) =>
      stopping ? Promise.resolve('blocked' as const) : input.onRejected(rejection)
  }
  try {
    for (const connection of settings.connections ?? []) {
      const identity = `${connection.source}|${connection.tenant}|${connection.appId}`
      if (seen.has(identity)) {
        continue
      }
      seen.add(identity)
      const adapter = input.adapterFor(connection)
      if (adapter === null || !isReceiving(adapter)) {
        continue
      }
      live.push(await adapter.start(handlers))
    }
  } catch (error) {
    stopping = true
    const cleanupErrors = await stopLive(live)
    if (cleanupErrors.length > 0) {
      throw new ImIngressStartError([error, ...cleanupErrors], async () => {
        const retryErrors = await stopLive(live)
        if (retryErrors.length > 0) {
          throw new AggregateError(retryErrors, 'some IM connections still could not be stopped')
        }
      })
    }
    throw error
  }
  return {
    stop: async () => {
      stopping = true
      const errors = await stopLive(live)
      if (errors.length > 0) {
        throw new AggregateError(errors, 'some IM connections could not be stopped; retry stop()')
      }
    }
  }
}

function isReceiving(adapter: ImAdapter): adapter is Exclude<ImAdapter, SendOnlyImAdapter> {
  return adapter.canReceive
}

/**
 * Stop every live handle in reverse start order, removing each one that closed. A handle that
 * throws stays in `live` so a later `stop()` retries it; one platform's failure never keeps the
 * others running.
 */
async function stopLive(live: ImAdapterHandle[]): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const handle of live.toReversed()) {
    try {
      await handle.stop()
      live.splice(live.indexOf(handle), 1)
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

function noopHandle(): ImIngressHandle {
  return { stop: async () => {} }
}

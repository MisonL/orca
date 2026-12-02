/**
 * The IM connection lifecycle (M4 §5.3): read the configured connections, build one receiving
 * adapter per platform identity, and stop them together. The adapters own reconnect/backoff; this
 * module owns "one connection per (source, tenant, appId)" and a teardown that cannot leave half a
 * bot running.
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
}

export type ImIngressHandle = { stop(): Promise<void> }

export async function startImIngress(input: ImIngressInput): Promise<ImIngressHandle> {
  const settings = input.settings()
  if (settings?.enabled !== true) {
    return noopHandle()
  }
  const seen = new Set<string>()
  const handles: ImAdapterHandle[] = []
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
      handles.push(await adapter.start({ onEvent: input.onEvent }))
    }
  } catch (error) {
    await stopAll(handles)
    throw error
  }
  return { stop: () => stopAll(handles) }
}

function isReceiving(adapter: ImAdapter): adapter is Exclude<ImAdapter, SendOnlyImAdapter> {
  return adapter.canReceive
}

async function stopAll(handles: ImAdapterHandle[]): Promise<void> {
  for (const handle of handles.toReversed()) {
    try {
      await handle.stop()
    } catch {
      // Stopping is best effort: one platform's close failure must not keep the others running.
    }
  }
}

function noopHandle(): ImIngressHandle {
  return { stop: async () => {} }
}

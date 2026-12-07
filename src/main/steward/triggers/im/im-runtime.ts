/**
 * The IM runtime (M4 §5.3 7H): read the configured connections, build one receiving adapter per
 * connection from its credential entry, start ingress, and expose the two write-back entries the
 * router and the schedule pass call. A master switch off, or a stop, also closes write-back: the
 * same object that owns sending owns the kill switch, so a disabled connection cannot keep both
 * receiving and sending through a stale handle.
 *
 * The platform SDK gateways are imported lazily by their own files; a build with IM disabled never
 * loads one. `buildAdapter` is the seam tests use to avoid the SDKs entirely.
 */
import type { HumanAction } from '../../../../shared/steward-m3-types'
import type {
  StewardImConnection,
  StewardImSettings
} from '../../../../shared/steward-settings-types'
import type { LedgerStore } from '../../ledger/store'
import { createDingtalkAdapter } from './dingtalk-adapter'
import { createDingtalkSdkGateway } from './dingtalk-sdk-gateway'
import { createFeishuAdapter } from './feishu-adapter'
import { createFeishuSdkGateway } from './feishu-sdk-gateway'
import { credentialFor, loadImCredentials, type ImCredentialEntry } from './im-credentials'
import { ImIngressStartError, startImIngress, type ImIngressHandle } from './im-ingress'
import type { ImAdapter, ImIngressHandlers, ImReplyTarget, ImSource } from './im-types'
import {
  DEGRADED_SKIP_NOTE_WINDOW_MS,
  writeBackDecisionAnswer,
  writeBackScheduleNotice,
  type ImWritebackAdapters
} from './im-writeback'
import { createSlackAdapter } from './slack-adapter'
import { createSlackSdkGateway } from './slack-sdk-gateway'
import { createWecomAdapter } from './wecom-adapter'
import { createWecomSdkGateway } from './wecom-sdk-gateway'

export type ImRuntimeInput = {
  settings: () => StewardImSettings | undefined
  credentialsPath: string
  store: LedgerStore
  onEvent: ImIngressHandlers['onEvent']
  onRejected: ImIngressHandlers['onRejected']
  now?: () => number
  /** Test seam: build an adapter without the platform SDKs. */
  buildAdapter?: (
    connection: StewardImConnection,
    entry: ImCredentialEntry
  ) => Promise<ImAdapter | null>
}

export type ImRuntimeHandle = {
  stop(): Promise<void>
  /** The "a person answered a card" write-back entry. */
  writeBackAnswer(input: { decisionId: number; action: HumanAction }): Promise<void>
  /** The "a schedule came due" write-back entry, sent to the project's first bound chat. */
  notifyScheduleFired(input: {
    projectId: string
    externalId: string
    text: string
    at: number
  }): Promise<void>
}

// The receipt goes to an external chat, where no UI language applies — the steward runs in both the
// window and the headless daemon, and chat members may not share a language — so every line carries
// the Chinese sentence the cards are written in and its English counterpart.
const ANSWER_TEXT: Record<HumanAction, string> = {
  'accept-output': '管家：已接受产出。\nSteward: output accepted.',
  'redo-output': '管家：已要求重做。\nSteward: redo requested.',
  acknowledge: '管家：已知悉。\nSteward: noted.',
  'retry-once': '管家：已同意重试一次。\nSteward: one retry approved.',
  'approve-dispatch-once': '管家：已批准派发一次。\nSteward: one dispatch approved.',
  'reject-dispatch': '管家：已拒绝派发。\nSteward: dispatch rejected.',
  'stop-run': '管家：已停止该任务。\nSteward: run stopped.'
}

export async function startImRuntime(input: ImRuntimeInput): Promise<ImRuntimeHandle> {
  const now = input.now ?? Date.now
  const settings = input.settings()
  if (settings?.enabled !== true) {
    return noopHandle()
  }
  const loaded = await loadImCredentials(input.credentialsPath)
  if (!loaded.ok) {
    // The reason names no path and no secret: an operator sees "why", not "what to cat".
    throw new Error(`IM credentials unavailable (${loaded.reason})`)
  }
  const adapters = new Map<string, ImAdapter>()
  const bySource = new Map<ImSource, ImAdapter>()
  const seen = new Set<string>()
  for (const connection of settings.connections ?? []) {
    const key = connectionKey(connection)
    // `startImIngress` starts only the first connection of one identity; building a second adapter
    // for the same key would leave write-back holding one that never started.
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    const entry = credentialFor(loaded.credentials, connection.credentialRef, connection.source)
    if (entry === null) {
      console.warn(`[steward] IM connection ${connection.id} has no credential entry; skipped`)
      continue
    }
    const adapter = await (input.buildAdapter ?? buildDefaultAdapter)(connection, entry)
    if (adapter === null) {
      console.warn(`[steward] IM connection ${connection.id} cannot start; skipped`)
      continue
    }
    adapters.set(key, adapter)
    if (!bySource.has(connection.source)) {
      bySource.set(connection.source, adapter)
    }
  }
  let live = true
  const adapterFor: ImWritebackAdapters = (chat, source) => {
    // Read the switch per send, like every other settings reader: turning IM off in the profile
    // stops outward messages without waiting for a restart.
    const current = input.settings()
    if (!live || current?.enabled !== true) {
      return null
    }
    if (chat !== null) {
      const key = `${chat.source}|${chat.tenant}|${chat.appId}`
      const configured = (current.connections ?? []).some(
        (connection) => connectionKey(connection) === key
      )
      return configured ? (adapters.get(key) ?? null) : null
    }
    // A callback carries no chat: the URL itself is addressed, so the platform's first adapter sends.
    return bySource.get(source) ?? null
  }
  const context = { store: input.store, adapters: adapterFor, now }
  let ingress: ImIngressHandle
  try {
    ingress = await startImIngress({
      settings: () => settings,
      adapterFor: (connection) => adapters.get(connectionKey(connection)) ?? null,
      onEvent: input.onEvent,
      onRejected: input.onRejected
    })
  } catch (error) {
    // A start that failed halfway may have left handles its own cleanup could not close. Retry that
    // cleanup once here, before the caller (which only logs) loses the retry function with the error.
    live = false
    adapters.clear()
    bySource.clear()
    if (error instanceof ImIngressStartError) {
      try {
        await error.retryStop()
      } catch (retryError) {
        console.error('[steward] IM start cleanup retry failed:', retryError)
      }
    }
    throw error
  }
  let stopping: Promise<void> | null = null
  return {
    async stop() {
      // Two owners may stop this (the host and the router's teardown); the second call must neither
      // re-close platform sockets nor report a failure that already happened once.
      stopping ??= (async () => {
        live = false
        adapters.clear()
        bySource.clear()
        await ingress.stop()
      })()
      try {
        await stopping
      } catch (error) {
        // A failed close leaves handles the ingress kept retryable; a cached rejection would hide
        // that second chance and leak the connection for the process's lifetime.
        stopping = null
        throw error
      }
    },
    async writeBackAnswer(answer) {
      await writeBackDecisionAnswer(context, {
        decisionId: answer.decisionId,
        text: ANSWER_TEXT[answer.action]
      })
    },
    async notifyScheduleFired(fired) {
      // Read the binding now, not at start: a chat added or unbound while IM runs is what the next
      // due instant must use.
      const current = input.settings()
      await writeBackScheduleNotice(context, {
        projectId: fired.projectId,
        externalId: fired.externalId,
        text: fired.text,
        target: current?.enabled === true ? scheduleTarget(current, fired.projectId) : null
      })
    }
  }
}

/** The chat a schedule's project is bound to, when it has one; no chat means no sustainable channel. */
function scheduleTarget(settings: StewardImSettings, projectId: string): ImReplyTarget | null {
  for (const connection of settings.connections ?? []) {
    const binding = connection.projects.find(
      (project) => project.projectId === projectId && project.chats.length > 0
    )
    const chatId = binding?.chats[0]
    if (chatId !== undefined) {
      return {
        kind: 'chat',
        chat: {
          tenant: connection.tenant,
          appId: connection.appId,
          source: connection.source,
          chatId
        }
      }
    }
  }
  return null
}

function connectionKey(connection: StewardImConnection): string {
  return `${connection.source}|${connection.tenant}|${connection.appId}`
}

async function buildDefaultAdapter(
  connection: StewardImConnection,
  entry: ImCredentialEntry
): Promise<ImAdapter | null> {
  switch (connection.transport) {
    case 'feishu-long-connection': {
      if (entry.appSecret === undefined) {
        return null
      }
      const gateway = await createFeishuSdkGateway({
        appId: connection.appId,
        appSecret: entry.appSecret
      })
      return createFeishuAdapter({ connection, gateway })
    }
    case 'slack-socket-mode': {
      if (entry.appToken === undefined || entry.botToken === undefined) {
        return null
      }
      const gateway = await createSlackSdkGateway({
        appToken: entry.appToken,
        botToken: entry.botToken
      })
      return createSlackAdapter({ connection, gateway })
    }
    case 'wecom-long-connection': {
      if (entry.botSecret === undefined) {
        return null
      }
      const gateway = await createWecomSdkGateway({
        botId: connection.appId,
        secret: entry.botSecret
      })
      return createWecomAdapter({ connection, gateway })
    }
    case 'dingtalk-stream': {
      if (entry.clientId === undefined || entry.clientSecret === undefined) {
        return null
      }
      const gateway = await createDingtalkSdkGateway({
        clientId: entry.clientId,
        clientSecret: entry.clientSecret,
        // Design §5.3: chatbotUserId identifies the bot, but the OpenAPI robotCode is the app's
        // AppKey (the credential's clientId). Using the (encrypted) chatbot id would fail every send.
        robotCode: entry.clientId
      })
      return createDingtalkAdapter({ connection, gateway })
    }
    case 'wecom-callback':
      // API-mode callback is deferred (§5.3 revision): no public callback in this build.
      return null
  }
}

/**
 * A runtime whose platform connections could not start (bad credential file, handshake failure).
 * It sends nothing and says so: the two write-back entries still record `no-writeback-channel`, so
 * the brief shows what did not go out instead of the failure living only in a console line.
 */
export function createDegradedImRuntime(
  store: LedgerStore,
  now: () => number = Date.now
): ImRuntimeHandle {
  const context = {
    store,
    adapters: (): ImAdapter | null => null,
    now,
    skipNoteWindowMs: DEGRADED_SKIP_NOTE_WINDOW_MS
  }
  return {
    async stop() {},
    async writeBackAnswer(answer) {
      await writeBackDecisionAnswer(context, {
        decisionId: answer.decisionId,
        text: ANSWER_TEXT[answer.action]
      })
    },
    async notifyScheduleFired(fired) {
      await writeBackScheduleNotice(context, {
        projectId: fired.projectId,
        externalId: fired.externalId,
        text: fired.text,
        target: null
      })
    }
  }
}

function noopHandle(): ImRuntimeHandle {
  return {
    async stop() {},
    async writeBackAnswer() {},
    async notifyScheduleFired() {}
  }
}

/**
 * The Feishu adapter (M4 §5.3): the long connection's `im.message.receive_v1` event becomes the
 * normalized IM event, and a reply goes back to the same `chat_id`. The SDK lives behind
 * `FeishuGateway`, so the mapping, the rejection path and the ack ordering are testable without a
 * tenant or a socket.
 *
 * The platform waits at most three seconds for the handler, so `start`'s handler resolves only after
 * `onEvent` / `onRejected` resolves — which is the durable ledger write, never the draft.
 */
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import type {
  ImEventContent,
  ImIngressHandlers,
  ImReplyTarget,
  ReceivingImAdapter
} from './im-types'
import { makeImIngressEvent } from './im-types'

/** The fields this version reads from one `im.message.receive_v1` event. */
export type FeishuInbound = {
  tenantKey: string
  appId: string
  senderOpenId: string
  senderType: string
  messageId: string
  chatId: string
  chatType: string
  messageType: string
  /** The platform's JSON string, for example `{"text":"..."}`. */
  content: string
  threadId?: string
  /** Message creation time in milliseconds, as the platform sends it. */
  createTime: string
}

export type FeishuGatewayHandle = { stop(): Promise<void> }

/**
 * The narrow SDK surface the adapter needs. A production implementation wraps
 * `@larksuiteoapi/node-sdk`; tests hand in a fake that records and drives deliveries.
 */
export type FeishuGateway = {
  start(handler: (event: FeishuInbound) => Promise<unknown>): Promise<FeishuGatewayHandle>
  sendText(chatId: string, text: string): Promise<void>
}

export type FeishuAdapterInput = {
  connection: StewardImConnection
  gateway: FeishuGateway
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Called when a send finally fails, so the host can surface it instead of only logging. */
  onSendFailure?: (error: unknown) => void
}

const RATE_LIMIT_CODE = 230_020
const MAX_RATE_LIMIT_RETRIES = 3
const BASE_BACKOFF_MS = 250

export function createFeishuAdapter(input: FeishuAdapterInput): ReceivingImAdapter {
  const now = input.now ?? Date.now
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  return {
    canReceive: true,
    async start(handlers: ImIngressHandlers) {
      const handle = await input.gateway.start(async (raw) => {
        const parsed = toIngressEvent(raw, input.connection, now())
        return 'kind' in parsed ? await handlers.onRejected(parsed) : await handlers.onEvent(parsed)
      })
      return { stop: () => handle.stop() }
    },
    async send(target: ImReplyTarget, text: string): Promise<void> {
      if (target.kind !== 'chat' || target.chat.source !== 'feishu') {
        throw new Error('Feishu send requires a Feishu chat target')
      }
      let attempt = 0
      for (;;) {
        try {
          await input.gateway.sendText(target.chat.chatId, text)
          return
        } catch (error) {
          if (isRateLimit(error) && attempt < MAX_RATE_LIMIT_RETRIES) {
            attempt += 1
            await sleep(BASE_BACKOFF_MS * 2 ** (attempt - 1))
            continue
          }
          input.onSendFailure?.(error)
          throw error
        }
      }
    }
  }
}

function toIngressEvent(raw: FeishuInbound, connection: StewardImConnection, receivedAt: number) {
  const tenant = nonEmpty(raw.tenantKey) ?? connection.tenant
  const appId = nonEmpty(raw.appId) ?? connection.appId
  const chatId = raw.chatId
  const threadId = nonEmpty(raw.threadId)
  const chat = {
    tenant,
    appId,
    source: 'feishu' as const,
    chatId,
    ...(threadId === null ? {} : { threadId })
  }
  const text = textOf(raw)
  const contentKind: ImEventContent = text === null ? 'mixed' : 'text'
  return makeImIngressEvent({
    messageId: raw.messageId,
    text: text ?? '',
    contentKind,
    from: { kind: 'feishu-open-id', value: raw.senderOpenId },
    chat,
    reply: chatId.trim() === '' ? { kind: 'none' } : { kind: 'chat', chat },
    messageAt: Number(raw.createTime),
    receivedAt
  })
}

function textOf(raw: FeishuInbound): string | null {
  if (raw.messageType !== 'text') {
    return null
  }
  try {
    const content = JSON.parse(raw.content) as { text?: unknown }
    return typeof content.text === 'string' ? content.text : null
  } catch {
    return null
  }
}

function isRateLimit(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === RATE_LIMIT_CODE
  )
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

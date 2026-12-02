/**
 * The DingTalk Stream adapter (M4 §5.3): the robot callback's text becomes an IM event, keyed by the
 * configured chatbot identity, `conversationId` and `msgId`. The reply target is the callback's
 * `sessionWebhook` until it expires; after that the chat channel (the robot API) owns write-back.
 *
 * The SDK lives behind `DingtalkGateway`. A message whose `senderStaffId` is not yet published uses
 * `senderId` with a different principal kind, so the allow-list cannot confuse the two.
 */
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import type {
  ImEventContent,
  ImIngressHandlers,
  ImPrincipal,
  ImReplyTarget,
  ReceivingImAdapter
} from './im-types'
import { makeImIngressEvent } from './im-types'

export type DingtalkInbound = {
  chatbotUserId: string
  msgId: string
  conversationId: string
  conversationType: string
  senderStaffId: string
  senderId: string
  msgType: string
  text: string
  /** Milliseconds, as the robot callback sends it. */
  createAt: number
  sessionWebhook: string
  /** Milliseconds; the webhook is unusable after this. */
  sessionWebhookExpiredTime: number
}

export type DingtalkGatewayHandle = { stop(): Promise<void> }

export type DingtalkGateway = {
  start(handler: (event: DingtalkInbound) => Promise<unknown>): Promise<DingtalkGatewayHandle>
  sendWebhook(url: string, text: string): Promise<void>
  sendChat(chatId: string, text: string): Promise<void>
}

export type DingtalkAdapterInput = {
  connection: StewardImConnection
  gateway: DingtalkGateway
  now?: () => number
  onSendFailure?: (error: unknown) => void
}

export function createDingtalkAdapter(input: DingtalkAdapterInput): ReceivingImAdapter {
  const now = input.now ?? Date.now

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
      try {
        if (target.kind === 'callback') {
          await input.gateway.sendWebhook(target.url, text)
          return
        }
        if (target.kind === 'chat' && target.chat.source === 'dingtalk') {
          await input.gateway.sendChat(target.chat.chatId, text)
          return
        }
        throw new Error('DingTalk send requires a DingTalk webhook or chat target')
      } catch (error) {
        input.onSendFailure?.(error)
        throw error
      }
    }
  }
}

function toIngressEvent(raw: DingtalkInbound, connection: StewardImConnection, receivedAt: number) {
  const chatbotUserId = nonEmpty(raw.chatbotUserId)
  const appId = chatbotUserId === connection.appId ? connection.appId : ''
  const chatId = raw.conversationId
  const chat = {
    tenant: connection.tenant,
    appId,
    source: 'dingtalk' as const,
    chatId
  }
  const text = raw.msgType === 'text' ? nonEmpty(raw.text) : null
  const contentKind: ImEventContent = text === null ? 'mixed' : 'text'
  const expiresAt = raw.sessionWebhookExpiredTime
  const webhook = nonEmpty(raw.sessionWebhook)
  const reply: ImReplyTarget =
    webhook !== null && Number.isFinite(expiresAt) && expiresAt > receivedAt
      ? { kind: 'callback', url: webhook, expiresAt, reusable: true, chat }
      : { kind: 'none' }
  return makeImIngressEvent({
    messageId: raw.msgId,
    text: text ?? '',
    contentKind,
    from: principalOf(raw),
    chat,
    reply,
    messageAt: toFinite(raw.createAt),
    receivedAt
  })
}

function principalOf(raw: DingtalkInbound): ImPrincipal {
  const staffId = nonEmpty(raw.senderStaffId)
  if (staffId !== null) {
    return { kind: 'dingtalk-staff-id', value: staffId }
  }
  return { kind: 'dingtalk-sender-id', value: nonEmpty(raw.senderId) ?? '' }
}

function toFinite(value: number): number {
  return Number.isFinite(value) ? value : Number.NaN
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

/**
 * The WeCom smart-robot adapter (M4 §5.3): the long connection pushes `aibot_msg_callback` text
 * messages; the adapter keys them by the configured bot, the group `chatid` (or the single chat's
 * `userid`), and `msgid`, and writes back through `aibot_send_msg`.
 *
 * The SDK lives behind `WecomGateway`, so the identity checks and the unsupported-content path are
 * testable without a tenant. A message for another bot is a rejection, not a drop: the ledger should
 * show that this connection saw traffic it refused to own.
 */
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import type {
  ImEventContent,
  ImIngressHandlers,
  ImReplyTarget,
  ReceivingImAdapter
} from './im-types'
import { makeImIngressEvent } from './im-types'
import { createWecomSendGate, type WecomSendGate } from './wecom-send-gate'

export type WecomInbound = {
  botId: string
  msgId: string
  /** Group chat id; absent for a single chat. */
  chatId?: string
  chatType: 'single' | 'group'
  userId: string
  msgType: string
  text: string
  /** Seconds, as the WeCom protocol sends it. */
  createTime?: number
}

export type WecomGatewayHandle = { stop(): Promise<void> }

export type WecomGateway = {
  start(handler: (event: WecomInbound) => Promise<unknown>): Promise<WecomGatewayHandle>
  sendText(chatId: string, text: string): Promise<void>
}

export type WecomAdapterInput = {
  connection: StewardImConnection
  gateway: WecomGateway
  now?: () => number
  /** The per-chat 30/min and 1,000/h budget; defaults to one gate per adapter. */
  sendGate?: WecomSendGate
  onSendFailure?: (error: unknown) => void
}

export function createWecomAdapter(input: WecomAdapterInput): ReceivingImAdapter {
  const now = input.now ?? Date.now
  const sendGate = input.sendGate ?? createWecomSendGate()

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
      if (target.kind !== 'chat' || target.chat.source !== 'wecom') {
        throw new Error('WeCom send requires a WeCom chat target')
      }
      if (!sendGate.allow(target.chat.chatId, now())) {
        // The platform's own limits (30/min, 1,000/h per conversation): refusing here makes the
        // outcome deterministic, and the caller sees it instead of a failed platform request.
        const error = new Error('WeCom write-back limit reached for this chat (30/min or 1000/h)')
        input.onSendFailure?.(error)
        throw error
      }
      try {
        await input.gateway.sendText(target.chat.chatId, text)
      } catch (error) {
        input.onSendFailure?.(error)
        throw error
      }
    }
  }
}

function toIngressEvent(raw: WecomInbound, connection: StewardImConnection, receivedAt: number) {
  const botId = nonEmpty(raw.botId)
  const appId = botId === connection.appId ? connection.appId : ''
  const chatId = raw.chatType === 'single' ? raw.userId : (nonEmpty(raw.chatId) ?? '')
  const chat = {
    tenant: connection.tenant,
    appId,
    source: 'wecom' as const,
    chatId
  }
  const text = raw.msgType === 'text' ? nonEmpty(raw.text) : null
  const contentKind: ImEventContent = text === null ? 'mixed' : 'text'
  const messageAt = toMilliseconds(raw.createTime)
  return makeImIngressEvent({
    messageId: raw.msgId,
    text: text ?? '',
    contentKind,
    from: { kind: 'wecom-userid', value: raw.userId },
    chat,
    reply: chatId.trim() === '' ? { kind: 'none' } : { kind: 'chat', chat },
    messageAt,
    receivedAt
  })
}

/** The payload carries Unix seconds; accept an already-millisecond value without doubling it. */
function toMilliseconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) {
    return Number.NaN
  }
  return seconds < 1_000_000_000_000 ? seconds * 1_000 : seconds
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

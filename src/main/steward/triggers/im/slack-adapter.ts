/**
 * The Slack adapter (M4 §5.3): Socket Mode pushes `app_mention` and `message.im` events; the adapter
 * normalizes the first user text it sees and sends replies with `chat.postMessage`. The SDK lives
 * behind `SlackGateway`, so the filtering and ack ordering are testable without a workspace.
 *
 * Bot messages and edit/delete subtypes are ignored silently: they are not user work, and recording
 * a diagnostic for every bot echo would drown the ledger. A message with no usable text is a
 * rejection, not a drop.
 */
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import type {
  ImEventContent,
  ImIngressHandlers,
  ImReplyTarget,
  ImSendReceipt,
  ReceivingImAdapter
} from './im-types'
import { makeImIngressEvent } from './im-types'

export type SlackInbound = {
  teamId: string
  userId: string
  channelId: string
  channelType: string
  /** Slack's message ts, also the dedupe key. */
  ts: string
  threadTs?: string
  /** Set for edits, deletes, file shares and other non-new-message events. */
  subtype?: string
  /** Set when another bot (including this one) sent the message. */
  botId?: string
  text: string
}

export type SlackGatewayHandle = { stop(): Promise<void> }

export type SlackGateway = {
  start(handler: (event: SlackInbound) => Promise<unknown>): Promise<SlackGatewayHandle>
  /** Answers whether Slack reported cutting this text (§4.13's second signal). */
  sendText(channelId: string, text: string): Promise<boolean>
}

export type SlackAdapterInput = {
  connection: StewardImConnection
  gateway: SlackGateway
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onSendFailure?: (error: unknown) => void
}

const RATE_LIMIT_CODE = 'slack_webapi_rate_limited_error'
const MAX_RATE_LIMIT_RETRIES = 3
const BASE_BACKOFF_MS = 1_000

export function createSlackAdapter(input: SlackAdapterInput): ReceivingImAdapter {
  const now = input.now ?? Date.now
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  return {
    canReceive: true,
    async start(handlers: ImIngressHandlers) {
      const handle = await input.gateway.start(async (raw) => {
        if ((raw.botId ?? '') !== '' || (raw.subtype ?? '') !== '') {
          return 'blocked'
        }
        const parsed = toIngressEvent(raw, input.connection, now())
        return 'kind' in parsed ? await handlers.onRejected(parsed) : await handlers.onEvent(parsed)
      })
      return { stop: () => handle.stop() }
    },
    async send(target: ImReplyTarget, text: string): Promise<ImSendReceipt> {
      if (target.kind !== 'chat' || target.chat.source !== 'slack') {
        throw new Error('Slack send requires a Slack chat target')
      }
      let attempt = 0
      for (;;) {
        try {
          return { platformTruncated: await input.gateway.sendText(target.chat.chatId, text) }
        } catch (error) {
          if (isRateLimit(error) && attempt < MAX_RATE_LIMIT_RETRIES) {
            attempt += 1
            await sleep(BASE_BACKOFF_MS * attempt)
            continue
          }
          input.onSendFailure?.(error)
          throw error
        }
      }
    }
  }
}

function toIngressEvent(raw: SlackInbound, connection: StewardImConnection, receivedAt: number) {
  const chatId = raw.channelId
  const threadId = nonEmpty(raw.threadTs)
  const chat = {
    tenant: nonEmpty(raw.teamId) ?? connection.tenant,
    appId: connection.appId,
    source: 'slack' as const,
    chatId,
    ...(threadId === null ? {} : { threadId })
  }
  const text = nonEmpty(raw.text)
  const contentKind: ImEventContent = text === null ? 'mixed' : 'text'
  return makeImIngressEvent({
    messageId: raw.ts,
    text: text ?? '',
    contentKind,
    from: { kind: 'slack-user-id', value: raw.userId },
    chat,
    reply: chatId.trim() === '' ? { kind: 'none' } : { kind: 'chat', chat },
    messageAt: Math.round(Number(raw.ts) * 1_000),
    receivedAt
  })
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

/**
 * The production Feishu gateway: the only file that imports `@larksuiteoapi/node-sdk`. It maps the
 * SDK's event payload to `FeishuInbound` and normalizes SDK failures so the adapter can recognize
 * the documented 230020 rate limit without depending on the SDK's error classes.
 *
 * The import is dynamic so the adapter and its tests never load the SDK, and so a packaged app that
 * has not enabled Feishu does not pay for it at boot.
 */
import type { FeishuGateway, FeishuGatewayHandle, FeishuInbound } from './feishu-adapter'

type FeishuSdkEvent = {
  tenant_key?: string
  app_id?: string
  sender?: {
    sender_id?: { open_id?: string }
    sender_type?: string
  }
  message?: {
    message_id?: string
    chat_id?: string
    chat_type?: string
    message_type?: string
    content?: string
    thread_id?: string
    create_time?: string
  }
}

type LarkSdk = {
  Client: new (options: { appId: string; appSecret: string }) => {
    im: {
      message: {
        create(payload: {
          data: { receive_id: string; msg_type: string; content: string }
          params: { receive_id_type: 'chat_id' }
        }): Promise<{ code?: number; msg?: string }>
      }
    }
  }
  WSClient: new (options: { appId: string; appSecret: string }) => {
    start(params: { eventDispatcher: unknown }): Promise<void>
    close(params?: { force?: boolean }): void
  }
  EventDispatcher: new (options: Record<string, never>) => {
    register(handles: Record<string, (data: FeishuSdkEvent) => Promise<void>>): unknown
  }
}

export type FeishuSdkGatewayInput = { appId: string; appSecret: string }

/**
 * R-IM-6: Feishu redelivers an event whose handler has not settled within 3 seconds, so the ledger
 * write the handler performs before acking must stay well under that. The plan's rule is measured,
 * not assumed: anything over a third of the budget is logged as a visible warning.
 */
export const FEISHU_ACK_BUDGET_MS = 3_000

/**
 * R-IM-6's visible warning. Returns whether it fired, so the boundary is pinned by a test rather
 * than by reading the console.
 */
export function warnIfAckBudgetExceeded(elapsedMs: number): boolean {
  if (elapsedMs <= FEISHU_ACK_BUDGET_MS / 3) {
    return false
  }
  console.warn(
    `[steward] Feishu event handling took ${String(Math.round(elapsedMs))}ms before the ack — over a third of the ${String(FEISHU_ACK_BUDGET_MS)}ms ack budget; Feishu may redeliver this event.`
  )
  return true
}

export async function createFeishuSdkGateway(input: FeishuSdkGatewayInput): Promise<FeishuGateway> {
  const lark = (await import('@larksuiteoapi/node-sdk')) as unknown as LarkSdk
  const client = new lark.Client({ appId: input.appId, appSecret: input.appSecret })
  const socket = new lark.WSClient({ appId: input.appId, appSecret: input.appSecret })

  return {
    async start(handler) {
      const dispatcher = new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
          // R-IM-6: the whole pre-ack path is timed — mapping the event and the handler's ledger
          // writes both delay the ack. The warning is in `finally`: a handler that spent the budget
          // and then rejected is exactly the redelivery risk the alarm exists for.
          const startedAt = performance.now()
          try {
            await handler(toFeishuInbound(data, input.appId))
          } finally {
            warnIfAckBudgetExceeded(performance.now() - startedAt)
          }
        }
      })
      await socket.start({ eventDispatcher: dispatcher })
      const handle: FeishuGatewayHandle = {
        stop: async () => {
          socket.close({ force: true })
        }
      }
      return handle
    },
    async sendText(chatId, text) {
      try {
        const response = await client.im.message.create({
          data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) },
          params: { receive_id_type: 'chat_id' }
        })
        if (typeof response.code === 'number' && response.code !== 0) {
          throw new FeishuSendError(response.code, response.msg ?? 'Feishu send failed')
        }
      } catch (error) {
        const code = feishuErrorCode(error)
        if (code === null) {
          throw error
        }
        throw new FeishuSendError(
          code,
          error instanceof Error ? error.message : 'Feishu send failed'
        )
      }
    }
  }
}

export class FeishuSendError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message)
    this.name = 'FeishuSendError'
  }
}

/** The Feishu error code, whether the SDK threw it directly or wrapped it in an HTTP response. */
export function feishuErrorCode(error: unknown): number | null {
  const direct = codeOf(error)
  if (direct !== null) {
    return direct
  }
  if (typeof error === 'object' && error !== null && 'response' in error) {
    const response = (error as { response?: { data?: unknown } }).response
    return codeOf(response?.data)
  }
  return null
}

export function toFeishuInbound(data: FeishuSdkEvent, fallbackAppId: string): FeishuInbound {
  const message = data.message ?? {}
  const threadId = message.thread_id?.trim() ?? ''
  return {
    tenantKey: data.tenant_key ?? '',
    appId: nonEmpty(data.app_id) ?? fallbackAppId,
    senderOpenId: data.sender?.sender_id?.open_id ?? '',
    senderType: data.sender?.sender_type ?? '',
    messageId: message.message_id ?? '',
    chatId: message.chat_id ?? '',
    chatType: message.chat_type ?? '',
    messageType: message.message_type ?? '',
    content: message.content ?? '',
    ...(threadId === '' ? {} : { threadId }),
    createTime: message.create_time ?? ''
  }
}

function codeOf(value: unknown): number | null {
  if (typeof value === 'object' && value !== null && 'code' in value) {
    const code = (value as { code?: unknown }).code
    return typeof code === 'number' ? code : null
  }
  return null
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

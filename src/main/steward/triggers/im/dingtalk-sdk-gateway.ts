/**
 * The production DingTalk gateway: Stream Mode `DWClient` + the robot callback's session webhook.
 * The SDK is imported dynamically; the adapter and its tests never load it.
 *
 * DingTalk retries an unacknowledged callback after about 60 seconds. The listener therefore calls
 * `socketCallBackResponse` only after the handler resolves, so a failed ledger write leaves the
 * callback unacknowledged and retryable. The per-message `sessionWebhook` is the write-back path.
 */
import type { DingtalkGateway, DingtalkGatewayHandle, DingtalkInbound } from './dingtalk-adapter'
import { createDingtalkRobotSender } from './dingtalk-robot'

type DingtalkSdkDownstream = {
  headers: { messageId: string }
  data: string
}

type DingtalkSdkModule = {
  DWClient: new (options: { clientId: string; clientSecret: string }) => {
    registerCallbackListener(
      topic: string,
      listener: (message: DingtalkSdkDownstream) => void
    ): unknown
    connect(): Promise<void>
    disconnect(): void
    socketCallBackResponse(messageId: string, result: unknown): void
  }
  TOPIC_ROBOT: string
}

export type DingtalkSdkGatewayInput = {
  clientId: string
  clientSecret: string
  /** The robot API's `robotCode` — the app's AppKey (credential `clientId`), not the chatbot id. */
  robotCode: string
}

export async function createDingtalkSdkGateway(
  input: DingtalkSdkGatewayInput
): Promise<DingtalkGateway> {
  const { DWClient, TOPIC_ROBOT } =
    (await import('dingtalk-stream')) as unknown as DingtalkSdkModule
  const client = new DWClient({ clientId: input.clientId, clientSecret: input.clientSecret })
  const robot = createDingtalkRobotSender({
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    robotCode: input.robotCode
  })

  return {
    async start(handler) {
      client.registerCallbackListener(TOPIC_ROBOT, (message) => {
        void (async () => {
          await handler(toDingtalkInbound(message))
          client.socketCallBackResponse(message.headers.messageId, 'SUCCESS')
        })().catch((error: unknown) => {
          // No ack: DingTalk redelivers after its timeout, which is what recovery wants.
          console.error('[steward] DingTalk delivery handler failed:', error)
        })
      })
      await client.connect()
      const handle: DingtalkGatewayHandle = {
        stop: async () => {
          client.disconnect()
        }
      }
      return handle
    },
    async sendWebhook(url, text) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content: text } })
      })
      if (!response.ok) {
        throw new Error(`DingTalk webhook answered ${String(response.status)}`)
      }
    },
    async sendChat(chatId, text) {
      await robot.sendChat(chatId, text)
    }
  }
}

export function toDingtalkInbound(message: DingtalkSdkDownstream): DingtalkInbound {
  let body: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(message.data) as unknown
    if (typeof parsed === 'object' && parsed !== null) {
      body = parsed as Record<string, unknown>
    }
  } catch {
    // A malformed payload still becomes an identity-missing diagnostic, not a crash.
  }
  const text = record(body.text)
  return {
    chatbotUserId: stringOf(body.chatbotUserId),
    msgId: stringOf(body.msgId),
    conversationId: stringOf(body.conversationId),
    conversationType: stringOf(body.conversationType),
    senderStaffId: stringOf(body.senderStaffId),
    senderId: stringOf(body.senderId),
    msgType: stringOf(body.msgtype),
    text: stringOf(text?.content),
    createAt: numberOf(body.createAt),
    sessionWebhook: stringOf(body.sessionWebhook),
    sessionWebhookExpiredTime: numberOf(body.sessionWebhookExpiredTime)
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numberOf(value: unknown): number {
  return typeof value === 'number' ? value : Number.NaN
}

/**
 * The production WeCom gateway: `@wecom/aibot-node-sdk`'s WSClient connects, authenticates and
 * pushes `aibot_msg_callback` frames. The SDK is imported dynamically so the adapter and its tests
 * never load it.
 *
 * The SDK has no separate ack frame: the callback is acknowledged by the eventual
 * `aibot_respond_msg` write-back, so a handler rejection is logged rather than acknowledged. The
 * ledger's `delivery-pending` recovery still covers a process that dies before the write-back.
 */
import type { WecomGateway, WecomGatewayHandle, WecomInbound } from './wecom-adapter'

type WecomSdkMessage = {
  msgid?: string
  aibotid?: string
  chatid?: string
  chattype?: string
  from?: { userid?: string }
  msgtype?: string
  text?: { content?: string }
  create_time?: number
  [key: string]: unknown
}

type WecomSdkFrame = { headers: { req_id: string }; body?: WecomSdkMessage }

type WecomSdkModule = {
  WSClient: new (options: { botId: string; secret: string }) => {
    on(event: string, listener: (data: WecomSdkFrame) => void): unknown
    once(event: 'authenticated', listener: () => void): unknown
    once(event: 'error', listener: (error: Error) => void): unknown
    connect(): unknown
    disconnect(): void
    sendMessage(
      chatId: string,
      body: { msgtype: 'markdown'; markdown: { content: string } }
    ): Promise<unknown>
  }
}

export type WecomSdkGatewayInput = { botId: string; secret: string }

export async function createWecomSdkGateway(input: WecomSdkGatewayInput): Promise<WecomGateway> {
  const { WSClient } = (await import('@wecom/aibot-node-sdk')) as unknown as WecomSdkModule
  const socket = new WSClient({ botId: input.botId, secret: input.secret })

  return {
    async start(handler) {
      socket.on('message', (frame) => {
        const inbound = toWecomInbound(frame.body)
        void handler(inbound).catch((error: unknown) => {
          console.error('[steward] WeCom delivery handler failed:', error)
        })
      })
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('WeCom long connection did not authenticate in time')),
          15_000
        )
        socket.once('authenticated', () => {
          clearTimeout(timer)
          resolve()
        })
        socket.once('error', (error) => {
          clearTimeout(timer)
          reject(error)
        })
        socket.connect()
      })
      const handle: WecomGatewayHandle = {
        stop: async () => {
          socket.disconnect()
        }
      }
      return handle
    },
    async sendText(chatId, text) {
      await socket.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: text } })
    }
  }
}

export function toWecomInbound(body: WecomSdkMessage | undefined): WecomInbound {
  const message = body ?? {}
  return {
    botId: message.aibotid ?? '',
    msgId: message.msgid ?? '',
    ...(message.chatid === undefined ? {} : { chatId: message.chatid }),
    chatType: message.chattype === 'single' ? 'single' : 'group',
    userId: message.from?.userid ?? '',
    msgType: message.msgtype ?? '',
    text: message.text?.content ?? '',
    ...(message.create_time === undefined ? {} : { createTime: message.create_time })
  }
}

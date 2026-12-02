/**
 * The production Slack gateway: Socket Mode plus `chat.postMessage`, behind the same structural
 * boundary as Feishu. Both SDKs are imported dynamically so the adapter and its tests never load
 * them, and an app with Slack disabled does not pay for them at boot.
 *
 * The Socket Mode listener acknowledges only after the handler resolves. A handler that throws
 * leaves the envelope unacknowledged, which is what makes Slack redeliver an event the ledger never
 * recorded.
 */
import type { SlackGateway, SlackGatewayHandle, SlackInbound } from './slack-adapter'

type SlackSdkEvent = {
  type?: string
  user?: string
  text?: string
  ts?: string
  channel?: string
  channel_type?: string
  thread_ts?: string
  subtype?: string
  bot_id?: string
}

type SlackSdkBody = { team_id?: string; api_app_id?: string }

type SlackSdkPayload = {
  ack: () => Promise<void>
  body: SlackSdkBody
  event: SlackSdkEvent
}

type SlackSocketModeModule = {
  SocketModeClient: new (options: { appToken: string }) => {
    on(event: string, listener: (payload: SlackSdkPayload) => Promise<void>): unknown
    start(): Promise<unknown>
    disconnect(): Promise<void>
  }
}

type SlackWebApiModule = {
  WebClient: new (token: string) => {
    chat: {
      postMessage(args: { channel: string; text: string }): Promise<unknown>
    }
  }
}

export type SlackSdkGatewayInput = { appToken: string; botToken: string }

export async function createSlackSdkGateway(input: SlackSdkGatewayInput): Promise<SlackGateway> {
  const { SocketModeClient } =
    (await import('@slack/socket-mode')) as unknown as SlackSocketModeModule
  const { WebClient } = (await import('@slack/web-api')) as unknown as SlackWebApiModule
  const socket = new SocketModeClient({ appToken: input.appToken })
  const web = new WebClient(input.botToken)

  return {
    async start(handler) {
      const listener = async (payload: SlackSdkPayload): Promise<void> => {
        await handler(toSlackInbound(payload.event, payload.body))
        await payload.ack()
      }
      socket.on('app_mention', listener)
      socket.on('message', listener)
      await socket.start()
      const handle: SlackGatewayHandle = {
        stop: async () => {
          await socket.disconnect()
        }
      }
      return handle
    },
    async sendText(channelId, text) {
      await web.chat.postMessage({ channel: channelId, text })
    }
  }
}

export function toSlackInbound(event: SlackSdkEvent, body: SlackSdkBody): SlackInbound {
  const threadTs = nonEmpty(event.thread_ts)
  const subtype = nonEmpty(event.subtype)
  const botId = nonEmpty(event.bot_id)
  return {
    teamId: body.team_id ?? '',
    userId: event.user ?? '',
    channelId: event.channel ?? '',
    channelType: event.channel_type ?? '',
    ts: event.ts ?? '',
    ...(threadTs === null ? {} : { threadTs }),
    ...(subtype === null ? {} : { subtype }),
    ...(botId === null ? {} : { botId }),
    text: event.text ?? ''
  }
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

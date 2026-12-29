/**
 * The production Slack gateway: Socket Mode plus `chat.postMessage`, behind the same structural
 * boundary as Feishu. Both SDKs load lazily through `createRequire` so the adapter and its tests
 * never load them, and an app with Slack disabled does not pay for them at boot.
 *
 * Require — never a dynamic ESM import — because the orcad server ships these SDKs as staged
 * minified CJS files without a package.json (`config/scripts/orcad-slack-sdk-package.mjs`); an ESM
 * import of that artifact exposes only `default`, and `new SocketModeClient()` then dies at
 * runtime. `orcad-slack-sdk-package.test.mjs` pins the staged artifact under the same require
 * semantics, and a source-shape test in this file's suite forbids any dynamic import here.
 *
 * The Socket Mode listener acknowledges only after the handler resolves. A handler that throws
 * leaves the envelope unacknowledged, which is what makes Slack redeliver an event the ledger never
 * recorded.
 */
import { createRequire } from 'node:module'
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

// Lazy synchronous loading keeps SDK parsing off startup; the same loader serves the Electron main
// bundle and the orcad server bundle, where the staged CJS artifact lives beside the server file.
const requireFromGateway = createRequire(__filename)

export async function createSlackSdkGateway(input: SlackSdkGatewayInput): Promise<SlackGateway> {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the pinned SDK exports the constructor described by the structural type above.
  const { SocketModeClient } = requireFromGateway('@slack/socket-mode') as SlackSocketModeModule
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the pinned SDK exports the constructor described by the structural type above.
  const { WebClient } = requireFromGateway('@slack/web-api') as SlackWebApiModule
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
      return await postTextWatchingTruncation((args) => web.chat.postMessage(args), channelId, text)
    }
  }
}

/**
 * The send path itself: post one text and read the platform's warning off the response, answering
 * whether Slack reported a cut. §4.13's second signal — the write-back bound is meant to make it
 * unreachable, so the caller can put it in the ledger instead of only the log.
 */
export async function postTextWatchingTruncation(
  post: (args: { channel: string; text: string }) => Promise<unknown>,
  channelId: string,
  text: string
): Promise<boolean> {
  return warnIfPlatformTruncated(channelId, await post({ channel: channelId, text }))
}

/**
 * §4.13's second signal: the write-back bound is meant to make a platform cut unreachable, so a
 * `warning: message_truncated` answer means the steward's counting was wrong and text was lost
 * without the truncation marker. Any other warning is logged under its own name and is neutral: the
 * caller puts this boolean in the ledger, so it may only be true when the platform reported a cut.
 */
export function warnIfPlatformTruncated(channelId: string, response: unknown): boolean {
  const warning =
    typeof response === 'object' && response !== null && 'warning' in response
      ? response.warning
      : null
  if (typeof warning !== 'string' || warning === '') {
    return false
  }
  console.warn(
    warning === 'message_truncated'
      ? `[steward] Slack chat.postMessage answered with warning ${warning} for channel ${channelId} — the platform cut a reply the steward believed fit its bound.`
      : `[steward] Slack chat.postMessage answered with warning ${warning} for channel ${channelId}.`
  )
  // Only a truncation warning is a cut. Returning true for any warning would write a ledger note
  // claiming a cut that the platform never reported — the failure mode this signal exists to catch.
  return warning === 'message_truncated'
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

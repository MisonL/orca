/**
 * The DingTalk robot API write-back (M4 §5.3): the channel a chat target uses when the message's
 * `sessionWebhook` has expired, and the only channel a schedule notice has.
 *
 * Two documented endpoints, split by the conversation id's own shape: an `openConversationId` starts
 * with `cid` and goes to `groupMessages/send`; anything else is treated as a user id and goes to the
 * one-to-one `oToMessages/batchSend`. Both use the app access token, fetched with `clientId` /
 * `clientSecret` and cached until shortly before it expires.
 *
 * The endpoint shapes and the id heuristic are **unverified against a real tenant**; a smoke test is
 * the acceptance gate (plan §6). Errors name the HTTP status and never the secret.
 */
const TOKEN_URL = 'https://api.dingtalk.com/v1.0/oauth2/accessToken'
const GROUP_URL = 'https://api.dingtalk.com/v1.0/robot/groupMessages/send'
const SINGLE_URL = 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'
/** A minute of margin: a token that expires mid-flight is worse than one refreshed early. */
const TOKEN_SKEW_MS = 60_000

export type DingtalkRobotInput = {
  clientId: string
  clientSecret: string
  /** The app's AppKey (credential `clientId`), which the robot OpenAPI calls `robotCode`. */
  robotCode: string
  fetchImpl?: typeof fetch
  now?: () => number
}

export type DingtalkRobotSender = {
  sendChat(chatId: string, text: string): Promise<void>
}

export function createDingtalkRobotSender(input: DingtalkRobotInput): DingtalkRobotSender {
  const fetchImpl = input.fetchImpl ?? fetch
  const now = input.now ?? Date.now
  let token: { value: string; expiresAt: number } | null = null

  const accessToken = async (): Promise<string> => {
    if (token !== null && now() < token.expiresAt) {
      return token.value
    }
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: input.clientId, appSecret: input.clientSecret })
    })
    if (!response.ok) {
      throw new Error(`DingTalk robot token answered ${String(response.status)}`)
    }
    const body = (await response.json()) as { accessToken?: unknown; expireIn?: unknown }
    if (typeof body.accessToken !== 'string' || body.accessToken.trim() === '') {
      throw new Error('DingTalk robot token answered without an accessToken')
    }
    const expireIn = typeof body.expireIn === 'number' ? body.expireIn : 7200
    token = { value: body.accessToken, expiresAt: now() + expireIn * 1000 - TOKEN_SKEW_MS }
    return token.value
  }

  return {
    async sendChat(chatId, text) {
      const token = await accessToken()
      const group = chatId.startsWith('cid')
      const payload = group
        ? {
            robotCode: input.robotCode,
            openConversationId: chatId,
            msgKey: 'sampleText',
            msgParam: JSON.stringify({ content: text })
          }
        : {
            robotCode: input.robotCode,
            userIds: [chatId],
            msgKey: 'sampleText',
            msgParam: JSON.stringify({ content: text })
          }
      const response = await fetchImpl(group ? GROUP_URL : SINGLE_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': token
        },
        body: JSON.stringify(payload)
      })
      if (!response.ok) {
        throw new Error(`DingTalk robot send answered ${String(response.status)}`)
      }
    }
  }
}

import { describe, expect, it, vi } from 'vitest'
import { createDingtalkRobotSender } from './dingtalk-robot'

const TOKEN_URL = 'https://api.dingtalk.com/v1.0/oauth2/accessToken'
const GROUP_URL = 'https://api.dingtalk.com/v1.0/robot/groupMessages/send'
const SINGLE_URL = 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

function sender(overrides: { now?: () => number } = {}) {
  const calls: { url: string; init: RequestInit | undefined }[] = []
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    if (String(url) === TOKEN_URL) {
      return json({ accessToken: 'token-1', expireIn: 7200 })
    }
    return json({ processQueryKey: 'q' })
  })
  const send = createDingtalkRobotSender({
    clientId: 'client-1',
    clientSecret: 'secret-1',
    robotCode: 'bot-1',
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...overrides
  })
  return { calls, fetchImpl, send }
}

function bodyOf(call: { init?: RequestInit }): Record<string, unknown> {
  return JSON.parse(String(call.init?.body ?? '{}')) as Record<string, unknown>
}

describe('createDingtalkRobotSender', () => {
  it('sends a group message through the robot API with a cached access token', async () => {
    const { calls, send } = sender()
    await send.sendChat('cid-group-1', 'done')
    await send.sendChat('cid-group-1', 'again')
    expect(calls.map((call) => call.url)).toEqual([TOKEN_URL, GROUP_URL, GROUP_URL])
    const [tokenCall, first, second] = calls
    expect(bodyOf(tokenCall)).toEqual({ appKey: 'client-1', appSecret: 'secret-1' })
    expect(first.init?.headers).toMatchObject({ 'x-acs-dingtalk-access-token': 'token-1' })
    expect(bodyOf(first)).toEqual({
      robotCode: 'bot-1',
      openConversationId: 'cid-group-1',
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content: 'done' })
    })
    expect(bodyOf(second)).toMatchObject({ msgParam: JSON.stringify({ content: 'again' }) })
  })

  it('refreshes the access token once its expiry has passed', async () => {
    let now = 1_000
    const { calls, send } = sender({ now: () => now })
    await send.sendChat('cid-group-1', 'first')
    now = 1_000 + 7_300_000
    await send.sendChat('cid-group-1', 'second')
    expect(calls.filter((call) => call.url === TOKEN_URL)).toHaveLength(2)
  })

  it('sends a one-to-one message to the user id when the chat is not a group id', async () => {
    const { calls, send } = sender()
    await send.sendChat('staff-1', 'done')
    expect(calls[1]?.url).toBe(SINGLE_URL)
    expect(bodyOf(calls[1] ?? {})).toEqual({
      robotCode: 'bot-1',
      userIds: ['staff-1'],
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content: 'done' })
    })
  })

  it('reports a failed token fetch without including the client secret', async () => {
    const fetchImpl = vi.fn(async () => json({ message: 'bad credential' }, 401))
    const send = createDingtalkRobotSender({
      clientId: 'client-1',
      clientSecret: 'secret-1',
      robotCode: 'bot-1',
      fetchImpl: fetchImpl as unknown as typeof fetch
    })
    let error: unknown
    try {
      await send.sendChat('cid-group-1', 'done')
    } catch (caught) {
      error = caught
    }
    expect(String(error)).toContain('answered 401')
    expect(String(error)).not.toContain('secret-1')
  })
})

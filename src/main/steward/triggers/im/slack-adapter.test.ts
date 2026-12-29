import { describe, expect, it, vi } from 'vitest'
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import type { ImAck, ImIngressHandlers } from './im-types'
import {
  createSlackAdapter,
  type SlackGateway,
  type SlackGatewayHandle,
  type SlackInbound
} from './slack-adapter'

const CONNECTION: StewardImConnection = {
  id: 'conn-slack',
  source: 'slack',
  transport: 'slack-socket-mode',
  tenant: 'T1',
  appId: 'B1',
  credentialRef: 'cred-slack',
  projects: [{ projectId: 'p1', chats: ['C1'], allowFrom: [] }]
}

const BASE: SlackInbound = {
  teamId: 'T1',
  userId: 'U1',
  channelId: 'C1',
  channelType: 'channel',
  ts: '1700000000.000100',
  threadTs: 'th-1',
  text: '<@B1> fix the build'
}

class FakeGateway implements SlackGateway {
  handler: ((event: SlackInbound) => Promise<unknown>) | null = null
  started = 0
  stopped = 0
  sent: { channelId: string; text: string }[] = []
  /** What the gateway answers for §4.13's second signal; a test flips it to simulate a platform cut. */
  truncatedAnswer = false

  send = vi.fn(async (channelId: string, text: string): Promise<boolean> => {
    this.sent.push({ channelId, text })
    return this.truncatedAnswer
  })

  async start(handler: (event: SlackInbound) => Promise<unknown>): Promise<SlackGatewayHandle> {
    this.started += 1
    this.handler = handler
    return {
      stop: async () => {
        this.stopped += 1
      }
    }
  }

  async sendText(channelId: string, text: string): Promise<boolean> {
    return await this.send(channelId, text)
  }
}

function handlers(over: Partial<ImIngressHandlers> = {}): ImIngressHandlers {
  return {
    onEvent: async () => 'accepted',
    onRejected: async () => 'blocked',
    ...over
  }
}

describe('createSlackAdapter', () => {
  it('maps an app mention into the IM event contract', async () => {
    const gateway = new FakeGateway()
    const seen: unknown[] = []
    const adapter = createSlackAdapter({
      connection: CONNECTION,
      gateway,
      now: () => 1_700_000_000_100
    })
    await adapter.start(
      handlers({
        onEvent: async (event) => {
          seen.push(event)
          return 'accepted'
        }
      })
    )
    await gateway.handler?.(BASE)
    expect(seen[0]).toMatchObject({
      source: 'slack',
      externalId: 'im:T1:B1:slack:C1:th-1:1700000000.000100',
      originKey: 'im:T1:B1:slack:C1:th-1',
      text: '<@B1> fix the build',
      from: { kind: 'slack-user-id', value: 'U1' },
      chat: { tenant: 'T1', appId: 'B1', source: 'slack', chatId: 'C1', threadId: 'th-1' },
      reply: {
        kind: 'chat',
        chat: { tenant: 'T1', appId: 'B1', source: 'slack', chatId: 'C1', threadId: 'th-1' }
      },
      messageAt: 1_700_000_000_000,
      receivedAt: 1_700_000_000_100
    })
  })

  it('keeps the thread ts in the origin key when Slack provides one', async () => {
    const gateway = new FakeGateway()
    const seen: { originKey: string }[] = []
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway })
    await adapter.start(
      handlers({
        onEvent: async (event) => {
          seen.push(event)
          return 'accepted'
        }
      })
    )
    await gateway.handler?.({ ...BASE, threadTs: '1700000000.000001' })
    expect(seen[0]?.originKey).toBe('im:T1:B1:slack:C1:1700000000.000001')
  })

  it('passes the delivery pipeline answer back to the platform', async () => {
    const gateway = new FakeGateway()
    const answers: ImAck[] = ['accepted', 'duplicate']
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway })
    await adapter.start(handlers({ onEvent: async () => answers.shift() ?? 'duplicate' }))
    await expect(gateway.handler?.(BASE)).resolves.toBe('accepted')
    await expect(gateway.handler?.(BASE)).resolves.toBe('duplicate')
  })

  it('ignores the bot’s own messages without recording a diagnostic', async () => {
    const gateway = new FakeGateway()
    const onEvent = vi.fn(async () => 'accepted' as const)
    const onRejected = vi.fn(async () => 'blocked' as const)
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent, onRejected })
    await expect(gateway.handler?.({ ...BASE, botId: 'B1' })).resolves.toBe('blocked')
    expect(onEvent).not.toHaveBeenCalled()
    expect(onRejected).not.toHaveBeenCalled()
  })

  it('ignores edited and deleted message subtypes', async () => {
    const gateway = new FakeGateway()
    const onEvent = vi.fn(async () => 'accepted' as const)
    const onRejected = vi.fn(async () => 'blocked' as const)
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent, onRejected })
    await expect(gateway.handler?.({ ...BASE, subtype: 'message_changed' })).resolves.toBe(
      'blocked'
    )
    await expect(gateway.handler?.({ ...BASE, subtype: 'message_deleted' })).resolves.toBe(
      'blocked'
    )
    expect(onEvent).not.toHaveBeenCalled()
    expect(onRejected).not.toHaveBeenCalled()
  })

  it('records an empty text delivery as unsupported content', async () => {
    const gateway = new FakeGateway()
    const onEvent = vi.fn(async () => 'accepted' as const)
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent, onRejected: rejected })
    await gateway.handler?.({ ...BASE, text: '   ' })
    expect(onEvent).not.toHaveBeenCalled()
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', reason: 'unsupported-content', source: 'slack' })
    )
  })

  it('records a delivery missing the channel as identity-missing', async () => {
    const gateway = new FakeGateway()
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent: async () => 'accepted', onRejected: rejected })
    await gateway.handler?.({ ...BASE, channelId: '' })
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', reason: 'identity-missing' })
    )
  })

  it('sends a text back to the channel', async () => {
    const gateway = new FakeGateway()
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway })
    await adapter.send(
      {
        kind: 'chat',
        chat: { tenant: 'T1', appId: 'B1', source: 'slack', chatId: 'C1' }
      },
      'done'
    )
    expect(gateway.sent).toEqual([{ channelId: 'C1', text: 'done' }])
  })

  it('carries the platform’s own cut back on the receipt, and none on a clean answer', async () => {
    const gateway = new FakeGateway()
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway })
    const target = {
      kind: 'chat',
      chat: { tenant: 'T1', appId: 'B1', source: 'slack', chatId: 'C1' }
    } as const
    await expect(adapter.send(target, 'done')).resolves.toEqual({ platformTruncated: false })
    gateway.truncatedAnswer = true
    await expect(adapter.send(target, 'done')).resolves.toEqual({ platformTruncated: true })
  })

  it('keeps the platform’s answer across a rate-limit retry', async () => {
    const gateway = new FakeGateway()
    gateway.truncatedAnswer = true
    gateway.send.mockRejectedValueOnce(
      Object.assign(new Error('ratelimited'), { code: 'slack_webapi_rate_limited_error' })
    )
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway, sleep: async () => {} })
    await expect(
      adapter.send(
        { kind: 'chat', chat: { tenant: 'T1', appId: 'B1', source: 'slack', chatId: 'C1' } },
        'done'
      )
    ).resolves.toEqual({ platformTruncated: true })
    expect(gateway.send).toHaveBeenCalledTimes(2)
  })

  it('backs off and retries Slack’s rate-limit error', async () => {
    const gateway = new FakeGateway()
    gateway.send.mockRejectedValueOnce(
      Object.assign(new Error('ratelimited'), { code: 'slack_webapi_rate_limited_error' })
    )
    const sleeps: number[] = []
    const adapter = createSlackAdapter({
      connection: CONNECTION,
      gateway,
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    })
    await adapter.send(
      { kind: 'chat', chat: { tenant: 'T1', appId: 'B1', source: 'slack', chatId: 'C1' } },
      'done'
    )
    expect(gateway.send).toHaveBeenCalledTimes(2)
    expect(sleeps).toHaveLength(1)
    expect(sleeps[0]).toBeGreaterThan(0)
  })

  it('surfaces a send failure after the retry budget', async () => {
    const gateway = new FakeGateway()
    gateway.send.mockRejectedValue(
      Object.assign(new Error('ratelimited'), { code: 'slack_webapi_rate_limited_error' })
    )
    const onSendFailure = vi.fn()
    const adapter = createSlackAdapter({
      connection: CONNECTION,
      gateway,
      sleep: async () => {},
      onSendFailure
    })
    await expect(
      adapter.send(
        { kind: 'chat', chat: { tenant: 'T1', appId: 'B1', source: 'slack', chatId: 'C1' } },
        'done'
      )
    ).rejects.toThrow('ratelimited')
    expect(onSendFailure).toHaveBeenCalledOnce()
  })

  it('refuses a non-Slack reply target and stops the gateway', async () => {
    const gateway = new FakeGateway()
    const adapter = createSlackAdapter({ connection: CONNECTION, gateway })
    await expect(adapter.send({ kind: 'none' }, 'done')).rejects.toThrow('Slack chat')
    const handle = await adapter.start(handlers())
    expect(gateway.started).toBe(1)
    await handle.stop()
    expect(gateway.stopped).toBe(1)
  })
})

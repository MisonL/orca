import { describe, expect, it, vi } from 'vitest'
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import type { ImAck, ImIngressHandlers } from './im-types'
import {
  createFeishuAdapter,
  type FeishuGateway,
  type FeishuGatewayHandle,
  type FeishuInbound
} from './feishu-adapter'

const CONNECTION: StewardImConnection = {
  id: 'conn-feishu',
  source: 'feishu',
  transport: 'feishu-long-connection',
  tenant: 'tenant-a',
  appId: 'app-1',
  credentialRef: 'cred-feishu',
  projects: [{ projectId: 'p1', chats: ['oc-1'], allowFrom: [] }]
}

const BASE: FeishuInbound = {
  tenantKey: 'tenant-a',
  appId: 'app-1',
  senderOpenId: 'ou-1',
  senderType: 'user',
  messageId: 'om-1',
  chatId: 'oc-1',
  chatType: 'group',
  messageType: 'text',
  content: JSON.stringify({ text: '@steward fix the build' }),
  threadId: 'th-1',
  createTime: '1700000000000'
}

class FakeGateway implements FeishuGateway {
  handler: ((event: FeishuInbound) => Promise<unknown>) | null = null
  started = 0
  stopped = 0
  sent: { chatId: string; text: string }[] = []
  send = vi.fn(async (chatId: string, text: string): Promise<void> => {
    this.sent.push({ chatId, text })
  })

  async start(handler: (event: FeishuInbound) => Promise<unknown>): Promise<FeishuGatewayHandle> {
    this.started += 1
    this.handler = handler
    return {
      stop: async () => {
        this.stopped += 1
      }
    }
  }

  async sendText(chatId: string, text: string): Promise<void> {
    await this.send(chatId, text)
  }
}

function handlers(over: Partial<ImIngressHandlers> = {}): ImIngressHandlers {
  return {
    onEvent: async () => 'accepted',
    onRejected: async () => 'blocked',
    ...over
  }
}

describe('createFeishuAdapter', () => {
  it('maps a Feishu text delivery into the IM event contract', async () => {
    const gateway = new FakeGateway()
    const seen: unknown[] = []
    const adapter = createFeishuAdapter({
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
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      source: 'feishu',
      externalId: 'im:tenant-a:app-1:feishu:oc-1:th-1:om-1',
      originKey: 'im:tenant-a:app-1:feishu:oc-1:th-1',
      text: '@steward fix the build',
      from: { kind: 'feishu-open-id', value: 'ou-1' },
      chat: {
        tenant: 'tenant-a',
        appId: 'app-1',
        source: 'feishu',
        chatId: 'oc-1',
        threadId: 'th-1'
      },
      reply: {
        kind: 'chat',
        chat: {
          tenant: 'tenant-a',
          appId: 'app-1',
          source: 'feishu',
          chatId: 'oc-1',
          threadId: 'th-1'
        }
      },
      messageAt: 1_700_000_000_000,
      receivedAt: 1_700_000_000_100
    })
  })

  it('passes the delivery pipeline answer back to the platform', async () => {
    const gateway = new FakeGateway()
    const answers: ImAck[] = ['accepted', 'duplicate']
    const adapter = createFeishuAdapter({ connection: CONNECTION, gateway })
    await adapter.start(
      handlers({
        onEvent: async () => answers.shift() ?? 'duplicate'
      })
    )
    await expect(gateway.handler?.(BASE)).resolves.toBe('accepted')
    await expect(gateway.handler?.(BASE)).resolves.toBe('duplicate')
  })

  it('records unsupported content as a rejection instead of silently dropping it', async () => {
    const gateway = new FakeGateway()
    const events = vi.fn(async () => 'accepted' as const)
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createFeishuAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent: events, onRejected: rejected })
    await gateway.handler?.({
      ...BASE,
      messageType: 'image',
      content: JSON.stringify({ image_key: 'k' })
    })
    expect(events).not.toHaveBeenCalled()
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'rejected',
        reason: 'unsupported-content',
        source: 'feishu',
        messageId: 'om-1'
      })
    )
  })

  it('records a delivery missing chat_id as identity-missing', async () => {
    const gateway = new FakeGateway()
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createFeishuAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent: async () => 'accepted', onRejected: rejected })
    await gateway.handler?.({ ...BASE, chatId: '' })
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', reason: 'identity-missing' })
    )
  })

  it('uses the connection app id when the event omits it', async () => {
    const gateway = new FakeGateway()
    const seen: { chat: { appId: string } }[] = []
    const adapter = createFeishuAdapter({ connection: CONNECTION, gateway })
    await adapter.start(
      handlers({
        onEvent: async (event) => {
          seen.push(event)
          return 'accepted'
        }
      })
    )
    await gateway.handler?.({ ...BASE, appId: '' })
    expect(seen[0]?.chat.appId).toBe('app-1')
  })

  it('sends a text back to the chat', async () => {
    const gateway = new FakeGateway()
    const adapter = createFeishuAdapter({ connection: CONNECTION, gateway })
    await adapter.send(
      {
        kind: 'chat',
        chat: { tenant: 'tenant-a', appId: 'app-1', source: 'feishu', chatId: 'oc-1' }
      },
      'done'
    )
    expect(gateway.sent).toEqual([{ chatId: 'oc-1', text: 'done' }])
  })

  it('backs off and retries the documented 230020 rate-limit error', async () => {
    const gateway = new FakeGateway()
    const rateLimit = Object.assign(new Error('rate limited'), { code: 230020 })
    gateway.send.mockRejectedValueOnce(rateLimit)
    const sleeps: number[] = []
    const adapter = createFeishuAdapter({
      connection: CONNECTION,
      gateway,
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    })
    await adapter.send(
      {
        kind: 'chat',
        chat: { tenant: 'tenant-a', appId: 'app-1', source: 'feishu', chatId: 'oc-1' }
      },
      'done'
    )
    expect(gateway.send).toHaveBeenCalledTimes(2)
    expect(sleeps).toHaveLength(1)
    expect(sleeps[0]).toBeGreaterThan(0)
  })

  it('surfaces a send failure after the retry budget and reports it visibly', async () => {
    const gateway = new FakeGateway()
    const rateLimit = Object.assign(new Error('rate limited'), { code: 230020 })
    gateway.send.mockRejectedValue(rateLimit)
    const onSendFailure = vi.fn()
    const adapter = createFeishuAdapter({
      connection: CONNECTION,
      gateway,
      sleep: async () => {},
      onSendFailure
    })
    await expect(
      adapter.send(
        {
          kind: 'chat',
          chat: { tenant: 'tenant-a', appId: 'app-1', source: 'feishu', chatId: 'oc-1' }
        },
        'done'
      )
    ).rejects.toThrow('rate limited')
    expect(onSendFailure).toHaveBeenCalledOnce()
  })

  it('refuses a reply target that is not a Feishu chat', async () => {
    const gateway = new FakeGateway()
    const adapter = createFeishuAdapter({ connection: CONNECTION, gateway })
    await expect(adapter.send({ kind: 'none' }, 'done')).rejects.toThrow('Feishu chat')
  })

  it('stops the gateway handle', async () => {
    const gateway = new FakeGateway()
    const adapter = createFeishuAdapter({ connection: CONNECTION, gateway })
    const handle = await adapter.start(handlers())
    expect(gateway.started).toBe(1)
    await handle.stop()
    expect(gateway.stopped).toBe(1)
  })
})

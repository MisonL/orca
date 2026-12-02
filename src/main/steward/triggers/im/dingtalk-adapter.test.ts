import { describe, expect, it, vi } from 'vitest'
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import type { ImIngressHandlers } from './im-types'
import {
  createDingtalkAdapter,
  type DingtalkGateway,
  type DingtalkGatewayHandle,
  type DingtalkInbound
} from './dingtalk-adapter'

const CONNECTION: StewardImConnection = {
  id: 'conn-ding',
  source: 'dingtalk',
  transport: 'dingtalk-stream',
  tenant: 'corp-1',
  appId: 'bot-1',
  credentialRef: 'cred-ding',
  projects: [{ projectId: 'p1', chats: ['cid-1'], allowFrom: [] }]
}

const BASE: DingtalkInbound = {
  chatbotUserId: 'bot-1',
  msgId: 'msg-1',
  conversationId: 'cid-1',
  conversationType: '2',
  senderStaffId: 'staff-1',
  senderId: 'sender-1',
  msgType: 'text',
  text: 'fix the build',
  createAt: 1_700_000_000_000,
  sessionWebhook: 'https://example.invalid/webhook',
  sessionWebhookExpiredTime: 1_700_000_100_000
}

class FakeGateway implements DingtalkGateway {
  handler: ((event: DingtalkInbound) => Promise<unknown>) | null = null
  started = 0
  stopped = 0
  webhooks: { url: string; text: string }[] = []
  chats: { chatId: string; text: string }[] = []

  async start(
    handler: (event: DingtalkInbound) => Promise<unknown>
  ): Promise<DingtalkGatewayHandle> {
    this.started += 1
    this.handler = handler
    return {
      stop: async () => {
        this.stopped += 1
      }
    }
  }

  async sendWebhook(url: string, text: string): Promise<void> {
    this.webhooks.push({ url, text })
  }

  async sendChat(chatId: string, text: string): Promise<void> {
    this.chats.push({ chatId, text })
  }
}

function handlers(over: Partial<ImIngressHandlers> = {}): ImIngressHandlers {
  return {
    onEvent: async () => 'accepted',
    onRejected: async () => 'blocked',
    ...over
  }
}

describe('createDingtalkAdapter', () => {
  it('maps a group text into the IM event contract', async () => {
    const gateway = new FakeGateway()
    const seen: unknown[] = []
    const adapter = createDingtalkAdapter({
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
      source: 'dingtalk',
      externalId: 'im:corp-1:bot-1:dingtalk:cid-1:2023-11-15:msg-1',
      originKey: 'im:corp-1:bot-1:dingtalk:cid-1:2023-11-15',
      text: 'fix the build',
      from: { kind: 'dingtalk-staff-id', value: 'staff-1' },
      chat: { tenant: 'corp-1', appId: 'bot-1', source: 'dingtalk', chatId: 'cid-1' },
      reply: {
        kind: 'callback',
        url: 'https://example.invalid/webhook',
        expiresAt: 1_700_000_100_000,
        reusable: true,
        chat: { tenant: 'corp-1', appId: 'bot-1', source: 'dingtalk', chatId: 'cid-1' }
      },
      messageAt: 1_700_000_000_000,
      receivedAt: 1_700_000_000_100
    })
  })

  it('uses senderId before the staff id is published', async () => {
    const gateway = new FakeGateway()
    const seen: { from: { kind: string; value: string } }[] = []
    const adapter = createDingtalkAdapter({ connection: CONNECTION, gateway })
    await adapter.start(
      handlers({
        onEvent: async (event) => {
          seen.push(event)
          return 'accepted'
        }
      })
    )
    await gateway.handler?.({ ...BASE, senderStaffId: '', senderId: 'sender-1' })
    expect(seen[0]?.from).toEqual({ kind: 'dingtalk-sender-id', value: 'sender-1' })
  })

  it('refuses a message for another chatbot', async () => {
    const gateway = new FakeGateway()
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createDingtalkAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent: async () => 'accepted', onRejected: rejected })
    await gateway.handler?.({ ...BASE, chatbotUserId: 'bot-2' })
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', reason: 'identity-missing' })
    )
  })

  it('refuses a group message without a conversation id', async () => {
    const gateway = new FakeGateway()
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createDingtalkAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent: async () => 'accepted', onRejected: rejected })
    await gateway.handler?.({ ...BASE, conversationId: '' })
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', reason: 'identity-missing' })
    )
  })

  it('records unsupported content instead of dropping it', async () => {
    const gateway = new FakeGateway()
    const events = vi.fn(async () => 'accepted' as const)
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createDingtalkAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent: events, onRejected: rejected })
    await gateway.handler?.({ ...BASE, msgType: 'picture', text: '' })
    expect(events).not.toHaveBeenCalled()
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', reason: 'unsupported-content' })
    )
  })

  it('falls back to no write-back target when the webhook has expired', async () => {
    const gateway = new FakeGateway()
    const seen: { reply: { kind: string } }[] = []
    const adapter = createDingtalkAdapter({
      connection: CONNECTION,
      gateway,
      now: () => 1_700_000_200_000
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
    expect(seen[0]?.reply.kind).toBe('none')
  })

  it('sends through the webhook or the chat channel by target kind', async () => {
    const gateway = new FakeGateway()
    const adapter = createDingtalkAdapter({ connection: CONNECTION, gateway })
    await adapter.send(
      { kind: 'callback', url: 'https://example.invalid/webhook', expiresAt: 9, reusable: true },
      'done'
    )
    await adapter.send(
      {
        kind: 'chat',
        chat: { tenant: 'corp-1', appId: 'bot-1', source: 'dingtalk', chatId: 'cid-1' }
      },
      'done'
    )
    expect(gateway.webhooks).toEqual([{ url: 'https://example.invalid/webhook', text: 'done' }])
    expect(gateway.chats).toEqual([{ chatId: 'cid-1', text: 'done' }])
  })

  it('surfaces a send failure and stops the gateway', async () => {
    const gateway = new FakeGateway()
    const onSendFailure = vi.fn()
    const adapter = createDingtalkAdapter({ connection: CONNECTION, gateway, onSendFailure })
    gateway.sendWebhook = async () => {
      throw new Error('webhook expired')
    }
    await expect(
      adapter.send(
        { kind: 'callback', url: 'https://example.invalid/webhook', expiresAt: 9, reusable: true },
        'done'
      )
    ).rejects.toThrow('webhook expired')
    expect(onSendFailure).toHaveBeenCalledOnce()
    const handle = await adapter.start(handlers())
    await handle.stop()
    expect(gateway.started).toBe(1)
    expect(gateway.stopped).toBe(1)
  })
})

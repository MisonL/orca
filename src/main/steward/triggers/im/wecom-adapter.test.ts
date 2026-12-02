import { describe, expect, it, vi } from 'vitest'
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import type { ImIngressHandlers } from './im-types'
import {
  createWecomAdapter,
  type WecomGateway,
  type WecomGatewayHandle,
  type WecomInbound
} from './wecom-adapter'

const CONNECTION: StewardImConnection = {
  id: 'conn-wecom',
  source: 'wecom',
  transport: 'wecom-long-connection',
  tenant: 'corp-1',
  appId: 'bot-1',
  credentialRef: 'cred-wecom',
  projects: [{ projectId: 'p1', chats: ['chat-1'], allowFrom: [] }]
}

const BASE: WecomInbound = {
  botId: 'bot-1',
  msgId: 'msg-1',
  chatId: 'chat-1',
  chatType: 'group',
  userId: 'zhangsan',
  msgType: 'text',
  text: 'fix the build',
  createTime: 1_700_000_000
}

class FakeGateway implements WecomGateway {
  handler: ((event: WecomInbound) => Promise<unknown>) | null = null
  started = 0
  stopped = 0
  sent: { chatId: string; text: string }[] = []
  send = vi.fn(async (chatId: string, text: string): Promise<void> => {
    this.sent.push({ chatId, text })
  })

  async start(handler: (event: WecomInbound) => Promise<unknown>): Promise<WecomGatewayHandle> {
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

describe('createWecomAdapter', () => {
  it('maps a group text into the IM event contract', async () => {
    const gateway = new FakeGateway()
    const seen: unknown[] = []
    const adapter = createWecomAdapter({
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
      source: 'wecom',
      externalId: 'im:corp-1:bot-1:wecom:chat-1:2023-11-15:msg-1',
      originKey: 'im:corp-1:bot-1:wecom:chat-1:2023-11-15',
      text: 'fix the build',
      from: { kind: 'wecom-userid', value: 'zhangsan' },
      chat: { tenant: 'corp-1', appId: 'bot-1', source: 'wecom', chatId: 'chat-1' },
      reply: {
        kind: 'chat',
        chat: { tenant: 'corp-1', appId: 'bot-1', source: 'wecom', chatId: 'chat-1' }
      },
      messageAt: 1_700_000_000_000,
      receivedAt: 1_700_000_000_100
    })
  })

  it('keys a single chat by the user id', async () => {
    const gateway = new FakeGateway()
    const seen: { chat: { chatId: string } }[] = []
    const adapter = createWecomAdapter({ connection: CONNECTION, gateway })
    await adapter.start(
      handlers({
        onEvent: async (event) => {
          seen.push(event)
          return 'accepted'
        }
      })
    )
    await gateway.handler?.({ ...BASE, chatType: 'single', chatId: undefined })
    expect(seen[0]?.chat.chatId).toBe('zhangsan')
  })

  it('refuses a message addressed to another bot', async () => {
    const gateway = new FakeGateway()
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createWecomAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent: async () => 'accepted', onRejected: rejected })
    await gateway.handler?.({ ...BASE, botId: 'bot-2' })
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', reason: 'identity-missing' })
    )
  })

  it('refuses a group message without a chat id', async () => {
    const gateway = new FakeGateway()
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createWecomAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent: async () => 'accepted', onRejected: rejected })
    await gateway.handler?.({ ...BASE, chatId: '' })
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', reason: 'identity-missing' })
    )
  })

  it('records unsupported content instead of dropping it', async () => {
    const gateway = new FakeGateway()
    const events = vi.fn(async () => 'accepted' as const)
    const rejected = vi.fn(async () => 'blocked' as const)
    const adapter = createWecomAdapter({ connection: CONNECTION, gateway })
    await adapter.start({ onEvent: events, onRejected: rejected })
    await gateway.handler?.({ ...BASE, msgType: 'image', text: '' })
    expect(events).not.toHaveBeenCalled()
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rejected', reason: 'unsupported-content' })
    )
  })

  it('sends a text back to the chat', async () => {
    const gateway = new FakeGateway()
    const adapter = createWecomAdapter({ connection: CONNECTION, gateway })
    await adapter.send(
      {
        kind: 'chat',
        chat: { tenant: 'corp-1', appId: 'bot-1', source: 'wecom', chatId: 'chat-1' }
      },
      'done'
    )
    expect(gateway.sent).toEqual([{ chatId: 'chat-1', text: 'done' }])
  })

  it('refuses the thirty-first write-back into one chat in a minute', async () => {
    const gateway = new FakeGateway()
    const onSendFailure = vi.fn()
    const adapter = createWecomAdapter({
      connection: CONNECTION,
      gateway,
      now: () => 1_700_000_000_000,
      onSendFailure
    })
    const target = {
      kind: 'chat' as const,
      chat: { tenant: 'corp-1', appId: 'bot-1', source: 'wecom' as const, chatId: 'chat-1' }
    }
    for (let index = 0; index < 30; index += 1) {
      await adapter.send(target, `m-${String(index)}`)
    }
    await expect(adapter.send(target, 'over')).rejects.toThrow(/30/)
    expect(gateway.sent).toHaveLength(30)
    expect(onSendFailure).toHaveBeenCalledOnce()
  })

  it('surfaces a send failure', async () => {
    const gateway = new FakeGateway()
    gateway.send.mockRejectedValueOnce(new Error('send failed'))
    const onSendFailure = vi.fn()
    const adapter = createWecomAdapter({ connection: CONNECTION, gateway, onSendFailure })
    await expect(
      adapter.send(
        {
          kind: 'chat',
          chat: { tenant: 'corp-1', appId: 'bot-1', source: 'wecom', chatId: 'chat-1' }
        },
        'done'
      )
    ).rejects.toThrow('send failed')
    expect(onSendFailure).toHaveBeenCalledOnce()
  })

  it('refuses a non-WeCom target and stops the gateway', async () => {
    const gateway = new FakeGateway()
    const adapter = createWecomAdapter({ connection: CONNECTION, gateway })
    await expect(adapter.send({ kind: 'none' }, 'done')).rejects.toThrow('WeCom chat')
    const handle = await adapter.start(handlers())
    await handle.stop()
    expect(gateway.started).toBe(1)
    expect(gateway.stopped).toBe(1)
  })
})

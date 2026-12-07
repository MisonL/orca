import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FEISHU_ACK_BUDGET_MS,
  createFeishuSdkGateway,
  feishuErrorCode,
  toFeishuInbound,
  warnIfAckBudgetExceeded
} from './feishu-sdk-gateway'

/** The SDK stand-in: captures the dispatcher's registered handlers so the gateway can be driven. */
const lark = vi.hoisted(() => {
  const state: { handlers: Record<string, (data: unknown) => Promise<void>> | null } = {
    handlers: null
  }
  class Client {
    im = { message: { create: async (): Promise<{ code: number }> => ({ code: 0 }) } }
  }
  class WSClient {
    async start(_params: { eventDispatcher: unknown }): Promise<void> {}
    close(_params?: { force?: boolean }): void {}
  }
  class EventDispatcher {
    register(handles: Record<string, (data: unknown) => Promise<void>>): unknown {
      state.handlers = handles
      return handles
    }
  }
  return { state, Client, WSClient, EventDispatcher }
})

vi.mock('@larksuiteoapi/node-sdk', () => lark)

describe('toFeishuInbound', () => {
  it('reads the event fields the adapter needs', () => {
    const inbound = toFeishuInbound(
      {
        tenant_key: 'tenant-a',
        app_id: 'app-1',
        sender: { sender_id: { open_id: 'ou-1' }, sender_type: 'user' },
        message: {
          message_id: 'om-1',
          chat_id: 'oc-1',
          chat_type: 'group',
          message_type: 'text',
          content: '{"text":"hi"}',
          thread_id: 'th-1',
          create_time: '1700000000000'
        }
      },
      'fallback-app'
    )
    expect(inbound).toEqual({
      tenantKey: 'tenant-a',
      appId: 'app-1',
      senderOpenId: 'ou-1',
      senderType: 'user',
      messageId: 'om-1',
      chatId: 'oc-1',
      chatType: 'group',
      messageType: 'text',
      content: '{"text":"hi"}',
      threadId: 'th-1',
      createTime: '1700000000000'
    })
  })

  it('falls back to the configured app id when the event omits one', () => {
    const inbound = toFeishuInbound(
      {
        sender: { sender_id: {}, sender_type: 'user' },
        message: {
          message_id: 'om-1',
          chat_id: 'oc-1',
          chat_type: 'p2p',
          message_type: 'text',
          content: '{"text":"hi"}',
          create_time: '1700000000000'
        }
      },
      'app-1'
    )
    expect(inbound.appId).toBe('app-1')
    expect(inbound.senderOpenId).toBe('')
    expect(inbound.threadId).toBeUndefined()
  })
})

describe('feishuErrorCode', () => {
  it('reads a top-level code', () => {
    expect(feishuErrorCode({ code: 230020 })).toBe(230020)
  })

  it('reads the HTTP response body the SDK wraps', () => {
    expect(feishuErrorCode({ response: { data: { code: 230020, msg: 'limited' } } })).toBe(230020)
  })

  it('answers null when the error carries no Feishu code', () => {
    expect(feishuErrorCode(new Error('socket closed'))).toBeNull()
    expect(feishuErrorCode(null)).toBeNull()
  })
})

describe('the Feishu ack budget (R-IM-6)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('warns only past a third of the budget, never at the boundary', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(warnIfAckBudgetExceeded(FEISHU_ACK_BUDGET_MS / 3)).toBe(false)
    expect(warn).not.toHaveBeenCalled()
    // Mutation: warn only at the full budget, or not at all → a handler one slow write short of
    // Feishu's redelivery stays invisible in the logs; R-IM-6 forbids exactly that.
    expect(warnIfAckBudgetExceeded(FEISHU_ACK_BUDGET_MS / 3 + 1)).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('ack budget')
  })

  it('times the registered event handler, so the warning fires on the real pre-ack path', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let handled = false
    const gateway = await createFeishuSdkGateway({ appId: 'cli_x', appSecret: 's' })
    await gateway.start(async () => {
      handled = true
    })
    const handler = lark.state.handlers?.['im.message.receive_v1']
    expect(handler).toBeDefined()
    const now = vi.spyOn(performance, 'now')
    now.mockReturnValueOnce(0).mockReturnValueOnce(FEISHU_ACK_BUDGET_MS / 3 + 1)
    await handler?.({})
    expect(handled).toBe(true)
    // Mutation: drop the timing wrap around `handler(...)` → this warning never fires from the
    // dispatcher, and the rule degrades back to a comment.
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('still warns when the handler fails, because the ack time was spent either way', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const gateway = await createFeishuSdkGateway({ appId: 'cli_x', appSecret: 's' })
    await gateway.start(async () => {
      throw new Error('ledger write failed')
    })
    const handler = lark.state.handlers?.['im.message.receive_v1']
    expect(handler).toBeDefined()
    const now = vi.spyOn(performance, 'now')
    now.mockReturnValueOnce(0).mockReturnValueOnce(FEISHU_ACK_BUDGET_MS / 3 + 1)
    // Mutation: warn only on the resolve path (no `finally`) → a handler that spends the budget
    // and then rejects loses the R-IM-6 alarm exactly when the event is also failing.
    await expect(handler?.({})).rejects.toThrow('ledger write failed')
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

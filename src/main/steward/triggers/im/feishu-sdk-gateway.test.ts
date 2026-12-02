import { describe, expect, it } from 'vitest'
import { feishuErrorCode, toFeishuInbound } from './feishu-sdk-gateway'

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

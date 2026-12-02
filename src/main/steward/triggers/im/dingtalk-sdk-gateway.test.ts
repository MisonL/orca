import { describe, expect, it } from 'vitest'
import { toDingtalkInbound } from './dingtalk-sdk-gateway'

describe('toDingtalkInbound', () => {
  it('parses the robot callback JSON', () => {
    const inbound = toDingtalkInbound({
      headers: { messageId: 'envelope-1' },
      data: JSON.stringify({
        chatbotUserId: 'bot-1',
        msgId: 'msg-1',
        conversationId: 'cid-1',
        conversationType: '2',
        senderStaffId: 'staff-1',
        senderId: 'sender-1',
        msgtype: 'text',
        text: { content: 'fix it' },
        createAt: 1_700_000_000_000,
        sessionWebhook: 'https://example.invalid/webhook',
        sessionWebhookExpiredTime: 1_700_000_100_000
      })
    })
    expect(inbound).toEqual({
      chatbotUserId: 'bot-1',
      msgId: 'msg-1',
      conversationId: 'cid-1',
      conversationType: '2',
      senderStaffId: 'staff-1',
      senderId: 'sender-1',
      msgType: 'text',
      text: 'fix it',
      createAt: 1_700_000_000_000,
      sessionWebhook: 'https://example.invalid/webhook',
      sessionWebhookExpiredTime: 1_700_000_100_000
    })
  })

  it('keeps a malformed payload keyable only by its empty identity', () => {
    const inbound = toDingtalkInbound({
      headers: { messageId: 'envelope-1' },
      data: 'not json'
    })
    expect(inbound).toMatchObject({ chatbotUserId: '', msgId: '', conversationId: '' })
  })
})

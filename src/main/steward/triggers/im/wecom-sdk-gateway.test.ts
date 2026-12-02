import { describe, expect, it } from 'vitest'
import { toWecomInbound } from './wecom-sdk-gateway'

describe('toWecomInbound', () => {
  it('reads a group text callback', () => {
    const inbound = toWecomInbound({
      msgid: 'msg-1',
      aibotid: 'bot-1',
      chatid: 'chat-1',
      chattype: 'group',
      from: { userid: 'zhangsan' },
      msgtype: 'text',
      text: { content: 'fix it' },
      create_time: 1_700_000_000
    })
    expect(inbound).toEqual({
      botId: 'bot-1',
      msgId: 'msg-1',
      chatId: 'chat-1',
      chatType: 'group',
      userId: 'zhangsan',
      msgType: 'text',
      text: 'fix it',
      createTime: 1_700_000_000
    })
  })

  it('leaves chatId absent for a single chat and text empty for non-text', () => {
    const inbound = toWecomInbound({
      msgid: 'msg-1',
      aibotid: 'bot-1',
      chattype: 'single',
      from: { userid: 'zhangsan' },
      msgtype: 'image',
      image: { url: 'https://example.invalid/x' }
    })
    expect(inbound.chatId).toBeUndefined()
    expect(inbound.text).toBe('')
    expect(inbound.createTime).toBeUndefined()
  })
})

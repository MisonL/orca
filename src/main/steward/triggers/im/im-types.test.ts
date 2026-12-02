import { describe, expect, it } from 'vitest'
import { imDayBucket, makeImEvent, makeImIngressEvent, type ImEventInput } from './im-types'

const base: ImEventInput = {
  messageId: 'om-1',
  text: '@steward fix the build',
  from: { kind: 'feishu-open-id', value: 'ou-1' },
  chat: {
    tenant: 'tenant-a',
    appId: 'app-1',
    source: 'feishu',
    chatId: 'chat-1',
    threadId: 'th-1'
  },
  reply: { kind: 'none' },
  messageAt: 1_700_000_000_000,
  receivedAt: 1_700_000_000_000
}

describe('makeImEvent', () => {
  it('computes both keys from the platform identity', () => {
    const event = makeImEvent(base)
    expect(event?.source).toBe('feishu')
    expect(event?.originKey).toBe('im:tenant-a:app-1:feishu:chat-1:th-1')
    expect(event?.externalId).toBe('im:tenant-a:app-1:feishu:chat-1:th-1:om-1')
  })

  it('uses a Shanghai day bucket when the platform has no thread', () => {
    // 2026-12-02T17:30:00Z is 2026-12-03 01:30 in Asia/Shanghai.
    const event = makeImEvent({
      ...base,
      chat: { ...base.chat, threadId: undefined },
      messageAt: Date.parse('2026-12-02T17:30:00Z'),
      receivedAt: Date.parse('2026-12-02T17:31:00Z')
    })
    expect(event?.originKey).toBe('im:tenant-a:app-1:feishu:chat-1:2026-12-03')
  })

  it('keeps one key when the same message is redelivered after local midnight', () => {
    // The platform's message time is stable; only the local receipt time crosses midnight.
    const messageAt = Date.parse('2026-12-02T15:59:59Z')
    const before = makeImEvent({
      ...base,
      chat: { ...base.chat, threadId: undefined },
      messageAt,
      receivedAt: Date.parse('2026-12-02T15:59:59Z')
    })
    const after = makeImEvent({
      ...base,
      chat: { ...base.chat, threadId: undefined },
      messageAt,
      receivedAt: Date.parse('2026-12-02T16:00:01Z')
    })
    expect(after?.externalId).toBe(before?.externalId)
    expect(after?.originKey).toBe(before?.originKey)
  })

  it('rejects non-text content with the full identity for a diagnostic record', () => {
    const rejected = makeImIngressEvent({ ...base, contentKind: 'image' })
    expect(rejected).toMatchObject({ kind: 'rejected', reason: 'unsupported-content' })
  })

  it('rejects missing identity as identity-missing before unsupported content', () => {
    const rejected = makeImIngressEvent({
      ...base,
      contentKind: 'image',
      chat: { ...base.chat, tenant: '' }
    })
    expect(rejected).toMatchObject({ kind: 'rejected', reason: 'identity-missing' })
  })

  it('rejects a delivery without a usable platform time', () => {
    const rejected = makeImIngressEvent({ ...base, messageAt: Number.NaN })
    expect(rejected).toMatchObject({ kind: 'rejected', reason: 'identity-missing' })
  })

  it.each(['tenant', 'appId', 'chatId'] as const)('refuses an event missing %s', (field) => {
    const chat = { ...base.chat, [field]: '' }
    expect(makeImEvent({ ...base, chat })).toBeNull()
  })

  it('refuses an event without a principal value', () => {
    expect(makeImEvent({ ...base, from: { kind: 'feishu-open-id', value: '  ' } })).toBeNull()
  })

  it('keeps the principal kind, so staffId and senderId never collapse', () => {
    const staff = makeImEvent({ ...base, from: { kind: 'dingtalk-staff-id', value: 'u1' } })
    const sender = makeImEvent({ ...base, from: { kind: 'dingtalk-sender-id', value: 'u1' } })
    expect(staff?.from.kind).toBe('dingtalk-staff-id')
    expect(sender?.from.kind).toBe('dingtalk-sender-id')
  })
})

describe('imDayBucket', () => {
  it('uses Asia/Shanghai regardless of the process timezone', () => {
    expect(imDayBucket(Date.parse('2026-12-02T17:30:00Z'))).toBe('2026-12-03')
    expect(imDayBucket(Date.parse('2026-12-02T15:59:59Z'))).toBe('2026-12-02')
  })
})

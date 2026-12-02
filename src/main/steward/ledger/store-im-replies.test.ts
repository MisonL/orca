import { describe, expect, it } from 'vitest'
import { makeStore, NOW } from '../router/runner.test-support'

describe('steward im replies', () => {
  it('stores one reply target per external event', () => {
    const store = makeStore()
    store.saveImReply({
      externalId: 'im:t:a:wecom:c:d:msg-1',
      projectId: 'p1',
      source: 'wecom',
      targetJson: JSON.stringify({
        kind: 'chat',
        chat: { tenant: 't', appId: 'a', source: 'wecom', chatId: 'c' }
      }),
      createdAt: NOW,
      expiresAt: null
    })
    expect(store.getImReply('im:t:a:wecom:c:d:msg-1')).toMatchObject({
      externalId: 'im:t:a:wecom:c:d:msg-1',
      projectId: 'p1',
      source: 'wecom',
      expiresAt: null,
      consumedAt: null
    })
  })

  it('consumes a one-time callback target exactly once', () => {
    const store = makeStore()
    store.saveImReply({
      externalId: 'im:t:a:dingtalk:c:d:msg-1',
      projectId: 'p1',
      source: 'dingtalk',
      targetJson: JSON.stringify({
        kind: 'callback',
        url: 'https://example.invalid/hook',
        expiresAt: NOW + 1_000,
        reusable: false
      }),
      createdAt: NOW,
      expiresAt: NOW + 1_000
    })
    expect(store.consumeImReply('im:t:a:dingtalk:c:d:msg-1', NOW)).toBe(true)
    expect(store.consumeImReply('im:t:a:dingtalk:c:d:msg-1', NOW)).toBe(false)
    expect(store.getImReply('im:t:a:dingtalk:c:d:msg-1')?.consumedAt).toBe(NOW)
  })

  it('answers null for an event it never saw, and keeps an expired row readable', () => {
    const store = makeStore()
    expect(store.getImReply('missing')).toBeNull()
    store.saveImReply({
      externalId: 'expired',
      projectId: 'p1',
      source: 'wecom',
      targetJson: JSON.stringify({ kind: 'none' }),
      createdAt: NOW,
      expiresAt: NOW - 1
    })
    expect(store.getImReply('expired')?.expiresAt).toBe(NOW - 1)
  })

  it('replaces the target when the same event is recorded again', () => {
    const store = makeStore()
    const base = {
      externalId: 'same',
      projectId: 'p1',
      source: 'wecom' as const,
      createdAt: NOW,
      expiresAt: null
    }
    store.saveImReply({ ...base, targetJson: JSON.stringify({ kind: 'none' }) })
    store.saveImReply({
      ...base,
      targetJson: JSON.stringify({
        kind: 'chat',
        chat: { tenant: 't', appId: 'a', source: 'wecom', chatId: 'c' }
      })
    })
    expect(store.getImReply('same')?.targetJson).toContain('"kind":"chat"')
  })
})

import { describe, expect, it } from 'vitest'
import { makeStore, NOW } from '../router/runner.test-support'
import { IM_REPLY_RETENTION_MS } from './store-im-replies'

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

  it('writes the trigger and its target in one call, and a duplicate keeps the first target', () => {
    const store = makeStore()
    const trigger = {
      id: 't-1',
      projectId: 'p1',
      source: 'im',
      externalId: 'im:t:a:feishu:c:d:msg-atomic',
      originKey: 'im:t:a:feishu:c:d',
      summary: 'atomic',
      state: { kind: 'delivery-pending' as const },
      at: NOW
    }
    const reply = {
      externalId: trigger.externalId,
      projectId: 'p1',
      source: 'feishu',
      targetJson: JSON.stringify({ kind: 'none' }),
      createdAt: NOW,
      expiresAt: null
    }
    expect(store.recordImTrigger(trigger, reply)).toMatchObject({ recorded: true })
    expect(store.getTrigger(trigger.externalId)?.state).toBe('delivery-pending')
    expect(store.getImReply(trigger.externalId)?.targetJson).toBe('{"kind":"none"}')
    const second = store.recordImTrigger(trigger, {
      ...reply,
      targetJson: JSON.stringify({ kind: 'none', second: true })
    })
    expect(second.recorded).toBe(false)
    expect(store.getImReply(trigger.externalId)?.targetJson).toBe('{"kind":"none"}')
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

  it('refuses to consume a row past its expiry, leaving it unconsumed', () => {
    const store = makeStore()
    store.saveImReply({
      externalId: 'expired-consume',
      projectId: 'p1',
      source: 'wecom',
      targetJson: JSON.stringify({ kind: 'none' }),
      createdAt: NOW,
      expiresAt: NOW - 1
    })
    expect(store.consumeImReply('expired-consume', NOW)).toBe(false)
    expect(store.getImReply('expired-consume')?.consumedAt).toBeNull()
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

describe('reply target retention', () => {
  const base = {
    projectId: 'p1',
    source: 'wecom' as const,
    targetJson: JSON.stringify({ kind: 'none' })
  }

  it('prunes spent and long-expired targets, keeping every row that can still send', () => {
    const store = makeStore()
    const longAgo = NOW - IM_REPLY_RETENTION_MS - 1
    // Seeded with an old createdAt so the opportunistic prune inside each save sees nothing to do;
    // this test pins the explicit sweep itself.
    store.saveImReply({ ...base, externalId: 'spent-old', createdAt: longAgo, expiresAt: null })
    store.saveImReply({ ...base, externalId: 'spent-new', createdAt: longAgo, expiresAt: null })
    store.saveImReply({
      ...base,
      externalId: 'expired-old',
      createdAt: longAgo,
      expiresAt: longAgo
    })
    store.saveImReply({
      ...base,
      externalId: 'expired-new',
      createdAt: longAgo,
      expiresAt: NOW - 1
    })
    store.saveImReply({
      ...base,
      externalId: 'chat-sustainable',
      createdAt: longAgo,
      expiresAt: null
    })
    store.consumeImReply('spent-old', longAgo)
    store.consumeImReply('spent-new', NOW)
    expect(store.pruneImReplies(NOW)).toBe(2)
    expect(store.getImReply('spent-old')).toBeNull()
    expect(store.getImReply('expired-old')).toBeNull()
    // Mutation: prune every consumed row, not just long-spent ones → the second answer to a card
    // loses its precise `consumed` reason a moment after it was recorded.
    expect(store.getImReply('spent-new')?.consumedAt).toBe(NOW)
    expect(store.getImReply('expired-new')).not.toBeNull()
    // A sustainable chat target never expires and is the only record of where a late answer goes.
    expect(store.getImReply('chat-sustainable')).not.toBeNull()
  })

  it('prunes on the next save, so the sidecar stays bounded without a scheduler', () => {
    const store = makeStore()
    const longAgo = NOW - IM_REPLY_RETENTION_MS - 1
    store.saveImReply({ ...base, externalId: 'spent-old', createdAt: longAgo, expiresAt: null })
    store.consumeImReply('spent-old', longAgo)
    store.saveImReply({ ...base, externalId: 'arrives-later', createdAt: NOW, expiresAt: null })
    // Mutation: prune only from the public method → a real deployment never calls it and the
    // sidecar grows one row per accepted IM event, forever.
    expect(store.getImReply('spent-old')).toBeNull()
    expect(store.getImReply('arrives-later')?.createdAt).toBe(NOW)
  })

  it('holds the boundary: a row exactly at the retention edge is not yet pruned', () => {
    const store = makeStore()
    store.saveImReply({
      ...base,
      externalId: 'edge',
      createdAt: NOW,
      expiresAt: NOW - IM_REPLY_RETENTION_MS
    })
    expect(store.pruneImReplies(NOW)).toBe(0)
    expect(store.getImReply('edge')).not.toBeNull()
  })
})

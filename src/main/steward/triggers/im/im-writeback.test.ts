import { describe, expect, it, vi } from 'vitest'
import { makeStore, NOW } from '../../router/runner.test-support'
import type { LedgerStore } from '../../ledger/store'
import type { ImAdapter, ImReplyTarget } from './im-types'
import {
  writeBackDecisionAnswer,
  writeBackImTarget,
  writeBackScheduleNotice,
  type ImWritebackAdapters
} from './im-writeback'

const CHAT: ImReplyTarget = {
  kind: 'chat',
  chat: { tenant: 'tenant-a', appId: 'app-1', source: 'feishu', chatId: 'chat-1' }
}

function adapters(): {
  registry: ImWritebackAdapters
  send: ReturnType<typeof vi.fn<(target: ImReplyTarget, text: string) => Promise<void>>>
} {
  const send = vi.fn(async () => {})
  const adapter: ImAdapter = { canReceive: false, send }
  return { registry: () => adapter, send }
}

function seeded(store: LedgerStore, target: ImReplyTarget, expiresAt: number | null = null): void {
  store.saveImReply({
    externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1',
    projectId: 'p1',
    source: 'feishu',
    targetJson: JSON.stringify(target),
    createdAt: NOW,
    expiresAt
  })
}

describe('writeBackImTarget', () => {
  it('sends a chat target through the platform adapter', async () => {
    const store = makeStore()
    seeded(store, CHAT)
    const { registry, send } = adapters()
    expect(
      await writeBackImTarget(
        { store, adapters: registry, now: () => NOW },
        { externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1', projectId: 'p1', text: 'done' }
      )
    ).toEqual({ outcome: 'sent' })
    expect(send).toHaveBeenCalledWith(CHAT, 'done')
  })

  it('consumes a one-time callback and refuses the second write-back', async () => {
    const store = makeStore()
    const callback: ImReplyTarget = {
      kind: 'callback',
      url: 'https://example.invalid/hook',
      expiresAt: NOW + 1_000,
      reusable: false
    }
    seeded(store, callback, callback.expiresAt)
    const { registry, send } = adapters()
    const context = { store, adapters: registry, now: () => NOW }
    const at = {
      externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1',
      projectId: 'p1',
      text: 'a'
    }
    expect(await writeBackImTarget(context, at)).toEqual({ outcome: 'sent' })
    expect(await writeBackImTarget(context, at)).toEqual({
      outcome: 'skipped',
      reason: 'consumed'
    })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('refuses an expired callback and records the skip once', async () => {
    const store = makeStore()
    seeded(
      store,
      {
        kind: 'callback',
        url: 'https://example.invalid/hook',
        expiresAt: NOW - 1,
        reusable: false
      },
      NOW - 1
    )
    const { registry, send } = adapters()
    const context = { store, adapters: registry, now: () => NOW }
    const at = {
      externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1',
      projectId: 'p1',
      text: 'a'
    }
    expect(await writeBackImTarget(context, at)).toEqual({ outcome: 'skipped', reason: 'expired' })
    expect(await writeBackImTarget(context, at)).toEqual({ outcome: 'skipped', reason: 'expired' })
    expect(send).not.toHaveBeenCalled()
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'note')).toHaveLength(1)
  })

  it('falls back to the conversation after a reusable callback expires', async () => {
    const store = makeStore()
    seeded(
      store,
      {
        kind: 'callback',
        url: 'https://example.invalid/hook',
        expiresAt: NOW - 1,
        reusable: true,
        chat: CHAT.chat
      },
      NOW - 1
    )
    const { registry, send } = adapters()
    expect(
      await writeBackImTarget(
        { store, adapters: registry, now: () => NOW },
        { externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1', projectId: 'p1', text: 'late' }
      )
    ).toEqual({ outcome: 'sent' })
    expect(send).toHaveBeenCalledWith(CHAT, 'late')
  })

  it('records no-writeback-channel when the event never carried a target', async () => {
    const store = makeStore()
    const { registry, send } = adapters()
    expect(
      await writeBackImTarget(
        { store, adapters: registry, now: () => NOW },
        { externalId: 'missing', projectId: 'p1', text: 'a' }
      )
    ).toEqual({ outcome: 'skipped', reason: 'no-writeback-channel' })
    expect(send).not.toHaveBeenCalled()
    expect(store.listProjectEvents('p1')).toMatchObject([
      { kind: 'note', dedupeKey: 'im-writeback:missing' }
    ])
  })

  it('records no-writeback-channel when no adapter exists for the source', async () => {
    const store = makeStore()
    seeded(store, CHAT)
    expect(
      await writeBackImTarget(
        { store, adapters: () => null, now: () => NOW },
        { externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1', projectId: 'p1', text: 'a' }
      )
    ).toEqual({ outcome: 'skipped', reason: 'no-writeback-channel' })
  })
})

describe('writeBackDecisionAnswer', () => {
  it('resolves the answered decision back to its IM event', async () => {
    const store = makeStore()
    seeded(store, CHAT)
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1',
      inputJson: '{}'
    })
    expect(claim.id).toBe(1)
    const { registry, send } = adapters()
    expect(
      await writeBackDecisionAnswer(
        { store, adapters: registry, now: () => NOW },
        { decisionId: 1, text: 'accepted' }
      )
    ).toEqual({ outcome: 'sent' })
    expect(send).toHaveBeenCalledWith(CHAT, 'accepted')
  })

  it('refuses a decision no ledger row is recorded for', async () => {
    const store = makeStore()
    const { registry, send } = adapters()
    expect(
      await writeBackDecisionAnswer(
        { store, adapters: registry, now: () => NOW },
        { decisionId: 999, text: 'accepted' }
      )
    ).toEqual({ outcome: 'skipped', reason: 'no-writeback-channel' })
    expect(send).not.toHaveBeenCalled()
  })
})

describe('writeBackScheduleNotice', () => {
  it('sends a schedule notice only to a sustainable chat target it was given', async () => {
    const store = makeStore()
    const { registry, send } = adapters()
    expect(
      await writeBackScheduleNotice(
        { store, adapters: registry, now: () => NOW },
        { projectId: 'p1', externalId: 'schedule:s1:1', text: 'standup', target: CHAT }
      )
    ).toEqual({ outcome: 'sent' })
    expect(send).toHaveBeenCalledWith(CHAT, 'standup')
  })

  it('records no-writeback-channel when a schedule has no chat target', async () => {
    const store = makeStore()
    const { registry, send } = adapters()
    expect(
      await writeBackScheduleNotice(
        { store, adapters: registry, now: () => NOW },
        { projectId: 'p1', externalId: 'schedule:s1:1', text: 'standup', target: null }
      )
    ).toEqual({ outcome: 'skipped', reason: 'no-writeback-channel' })
    expect(send).not.toHaveBeenCalled()
    expect(store.listProjectEvents('p1')).toMatchObject([
      { kind: 'note', dedupeKey: 'schedule-writeback:schedule:s1:1' }
    ])
  })
})

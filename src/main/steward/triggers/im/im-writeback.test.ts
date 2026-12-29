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

  it('names expiry rather than consumption when the callback itself has expired', async () => {
    const store = makeStore()
    seeded(
      store,
      {
        kind: 'callback',
        url: 'https://example.invalid/hook',
        expiresAt: NOW - 1,
        reusable: false
      },
      NOW + 60_000
    )
    const { registry, send } = adapters()
    expect(
      await writeBackImTarget(
        { store, adapters: registry, now: () => NOW },
        { externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1', projectId: 'p1', text: 'a' }
      )
    ).toEqual({ outcome: 'skipped', reason: 'expired' })
    expect(send).not.toHaveBeenCalled()
  })

  it('uses the target’s own expiry when the row carries none', async () => {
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
      null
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

  it('refuses a malformed chat target before calling an adapter', async () => {
    const store = makeStore()
    seeded(store, { kind: 'chat', chat: {} } as unknown as ImReplyTarget)
    const { registry, send } = adapters()
    expect(
      await writeBackImTarget(
        { store, adapters: registry, now: () => NOW },
        { externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1', projectId: 'p1', text: 'a' }
      )
    ).toEqual({ outcome: 'skipped', reason: 'no-writeback-channel' })
    expect(send).not.toHaveBeenCalled()
  })

  it('refuses a chat target whose thread id is not a string', async () => {
    const store = makeStore()
    seeded(store, {
      kind: 'chat',
      chat: { tenant: 'tenant-a', appId: 'app-1', source: 'feishu', chatId: 'chat-1', threadId: 42 }
    } as unknown as ImReplyTarget)
    const { registry, send } = adapters()
    // Mutation: drop the threadId type check from `isChat` → this target reaches the adapter with a
    // number where the platform SDK expects a thread string.
    expect(
      await writeBackImTarget(
        { store, adapters: registry, now: () => NOW },
        { externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1', projectId: 'p1', text: 'a' }
      )
    ).toEqual({ outcome: 'skipped', reason: 'no-writeback-channel' })
    expect(send).not.toHaveBeenCalled()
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

describe('writeBackImTarget failures', () => {
  it('records a send failure so the brief does not read it as delivered', async () => {
    const store = makeStore()
    seeded(store, CHAT)
    const send = vi.fn(async () => {
      throw new Error('platform answered 500')
    })
    await expect(
      writeBackImTarget(
        { store, adapters: () => ({ canReceive: false, send }), now: () => NOW },
        { externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1', projectId: 'p1', text: 'a' }
      )
    ).rejects.toThrow('answered 500')
    expect(store.listProjectEvents('p1')).toMatchObject([
      {
        kind: 'note',
        // Failure notes coalesce per project, source and window: a platform outage must not write
        // one note per answered card, and two broken platforms must stay two notes.
        dedupeKey: 'im-writeback-error:p1:feishu:472222'
      }
    ])
  })

  it('keeps one note per failing source in the same window', async () => {
    const store = makeStore()
    const feishuSend = vi.fn(async () => {
      throw new Error('feishu down')
    })
    const slackSend = vi.fn(async () => {
      throw new Error('slack down')
    })
    const feishuAdapter: ImAdapter = { canReceive: false, send: feishuSend }
    const slackAdapter: ImAdapter = { canReceive: false, send: slackSend }
    const context = {
      store,
      adapters: (_chat: unknown, source: string) =>
        source === 'slack' ? slackAdapter : feishuAdapter,
      now: () => NOW
    }
    for (const [externalId, source] of [
      ['im:tenant-a:app-1:feishu:chat-1:day:msg-1', 'feishu'],
      ['im:tenant-a:app-2:slack:chat-2:day:msg-1', 'slack']
    ] as const) {
      store.saveImReply({
        externalId,
        projectId: 'p1',
        source,
        targetJson: JSON.stringify(CHAT),
        createdAt: NOW,
        expiresAt: null
      })
      await expect(
        writeBackImTarget(context, { externalId, projectId: 'p1', text: 'a' })
      ).rejects.toThrow('down')
    }
    // Mutation: a key without the source merges both outages into one note, and the briefing
    // reads "one platform is down" while two are.
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'note')).toHaveLength(2)
  })

  it('coalesces repeated send failures within the window', async () => {
    const store = makeStore()
    const send = vi.fn(async () => {
      throw new Error('token revoked')
    })
    const adapter: ImAdapter = { canReceive: false, send }
    const context = { store, adapters: () => adapter, now: () => NOW }
    // Two different targets failing a minute apart: same window bucket, different instants.
    const ids = [
      'im:tenant-a:app-1:feishu:chat-1:day:msg-1',
      'im:tenant-a:app-1:feishu:chat-1:day:msg-2'
    ]
    for (const [index, externalId] of ids.entries()) {
      store.saveImReply({
        externalId,
        projectId: 'p1',
        source: 'feishu',
        targetJson: JSON.stringify(CHAT),
        createdAt: NOW,
        expiresAt: null
      })
      const at = { ...context, now: () => NOW + index * 60_000 }
      await expect(
        writeBackImTarget(at, { externalId, projectId: 'p1', text: 'a' })
      ).rejects.toThrow('revoked')
    }
    // Mutation: per-target or per-instant failure keys → a revoked token with a queue of answered
    // cards floods the project's event stream with near-identical notes.
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'note')).toHaveLength(1)
    // The next window records again: coalescing is a rate, not a one-time ceremony.
    const later = { ...context, now: () => NOW + 3_600_000 }
    await expect(
      writeBackImTarget(later, {
        externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1',
        projectId: 'p1',
        text: 'a'
      })
    ).rejects.toThrow('revoked')
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'note')).toHaveLength(2)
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

  it('does not write an IM note for a decision that was not an IM trigger', async () => {
    const store = makeStore()
    store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'sched:s1:1',
      inputJson: '{}'
    })
    const { registry } = adapters()
    expect(
      await writeBackDecisionAnswer(
        { store, adapters: registry, now: () => NOW },
        { decisionId: 1, text: 'accepted' }
      )
    ).toEqual({ outcome: 'skipped', reason: 'no-writeback-channel' })
    expect(store.listProjectEvents('p1')).toEqual([])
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

describe('skip notes under a degraded runtime', () => {
  it('coalesces skip notes to one per project per window, and reopens after it', async () => {
    const store = makeStore()
    const context = {
      store,
      adapters: () => null,
      now: () => NOW,
      skipNoteWindowMs: 3_600_000
    }
    await writeBackImTarget(context, { externalId: 'missing-a', projectId: 'p1', text: 'x' })
    await writeBackImTarget(context, { externalId: 'missing-b', projectId: 'p1', text: 'x' })
    // Mutation: drop the windowed key → each skipped write-back writes its own note again and an
    // outage buries the project's event stream in near-identical copies.
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'note')).toHaveLength(1)
    // Another project's outage is its own note, not this project's.
    await writeBackImTarget(context, { externalId: 'missing-c', projectId: 'p2', text: 'x' })
    expect(store.listProjectEvents('p2').filter((event) => event.kind === 'note')).toHaveLength(1)
    // Coalescing is a rate, not a one-time ceremony: the next window writes again.
    await writeBackImTarget(
      { ...context, now: () => NOW + 3_600_000 },
      { externalId: 'missing-d', projectId: 'p1', text: 'x' }
    )
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'note')).toHaveLength(2)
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

/** The structural discriminator for a truncation note: its dedupe key family, not its wording. */
function isTruncationNote(event: { kind: string; dedupeKey: string | null }): boolean {
  return event.kind === 'note' && event.dedupeKey?.startsWith('im-writeback-truncated') === true
}

describe('the outbound write-back bound (D-M5-16)', () => {
  const WECOM_CHAT: ImReplyTarget = {
    kind: 'chat',
    chat: { tenant: 'tenant-a', appId: 'app-1', source: 'wecom', chatId: 'chat-1' }
  }
  const SLACK_CHAT: ImReplyTarget = {
    kind: 'chat',
    chat: { tenant: 'tenant-a', appId: 'app-1', source: 'slack', chatId: 'C1' }
  }

  it('cuts an over-long reply to the platform bound, with the marker inside the bound', async () => {
    const store = makeStore()
    const { registry, send } = adapters()
    await writeBackScheduleNotice(
      { store, adapters: registry, now: () => NOW },
      { projectId: 'p1', externalId: 'schedule:s1:1', text: 'a'.repeat(21_000), target: WECOM_CHAT }
    )
    const sent = send.mock.calls[0][1]
    // Mutation: hand the raw text through → 21,000 bytes go to a platform whose bound is 20,480.
    expect(Buffer.byteLength(sent, 'utf8')).toBeLessThanOrEqual(20_480)
    expect(sent.startsWith('a'.repeat(20_000))).toBe(true)
    // What reached the person is not what the agent wrote: the cut has to say so, with both sizes.
    expect(sent).toContain(String(21_000))
    expect(sent).toContain(String(20_480))
  })

  it('records one visible note per source and window, and none for a reply that fit', async () => {
    const store = makeStore()
    const { registry } = adapters()
    const context = { store, adapters: registry, now: () => NOW }
    const truncationNotes = (): number =>
      store.listProjectEvents('p1').filter(isTruncationNote).length
    await writeBackScheduleNotice(context, {
      projectId: 'p1',
      externalId: 'schedule:s1:1',
      text: 'short',
      target: WECOM_CHAT
    })
    expect(store.listProjectEvents('p1')).toHaveLength(0)
    await writeBackScheduleNotice(context, {
      projectId: 'p1',
      externalId: 'schedule:s2:1',
      text: 'a'.repeat(21_000),
      target: WECOM_CHAT
    })
    await writeBackScheduleNotice(context, {
      projectId: 'p1',
      externalId: 'schedule:s3:1',
      text: 'b'.repeat(21_000),
      target: WECOM_CHAT
    })
    // Mutation: key the note per write-back instead of per window → two rows for one outage.
    expect(truncationNotes()).toBe(1)
    await writeBackScheduleNotice(
      { ...context, now: () => NOW + 3_600_000 },
      { projectId: 'p1', externalId: 'schedule:s4:1', text: 'c'.repeat(21_000), target: WECOM_CHAT }
    )
    expect(truncationNotes()).toBe(2)
  })

  it('does not record a truncation the platform never received', async () => {
    const store = makeStore()
    const send = vi.fn(async () => {
      throw new Error('platform answered 500')
    })
    await expect(
      writeBackScheduleNotice(
        { store, adapters: () => ({ canReceive: false, send }), now: () => NOW },
        {
          projectId: 'p1',
          externalId: 'schedule:s1:1',
          text: 'a'.repeat(21_000),
          target: WECOM_CHAT
        }
      )
    ).rejects.toThrow('answered 500')
    // The note tells the reader the cut text went out. Writing it before the send would leave that
    // claim in the ledger for a reply the platform rejected; the failure note is the true record.
    expect(store.listProjectEvents('p1').filter(isTruncationNote)).toHaveLength(0)
    expect(
      store
        .listProjectEvents('p1')
        .filter((event) => event.dedupeKey?.startsWith('im-writeback-error') === true)
    ).toHaveLength(1)
  })

  it('records a platform-side cut the write-back bound did not predict', async () => {
    const store = makeStore()
    const send = vi.fn(async () => ({ platformTruncated: true }))
    await writeBackScheduleNotice(
      { store, adapters: () => ({ canReceive: false, send }), now: () => NOW },
      { projectId: 'p1', externalId: 'schedule:s1:1', text: 'short', target: WECOM_CHAT }
    )
    const notes = store
      .listProjectEvents('p1')
      .filter((event) => event.dedupeKey?.startsWith('im-platform-cut') === true)
    // Mutation: drop the receipt check in sendThrough → the platform said it cut a reply and only a
    // log line, which rotates away, knows about it.
    expect(notes).toHaveLength(1)
  })

  it('says nothing when the adapter cannot answer, or answers clean', async () => {
    const cutNotes = (ledger: ReturnType<typeof makeStore>): number =>
      ledger
        .listProjectEvents('p1')
        .filter((event) => event.dedupeKey?.startsWith('im-platform-cut') === true).length
    const silent = makeStore()
    await writeBackScheduleNotice(
      {
        store: silent,
        adapters: () => ({
          canReceive: false,
          send: async () => {}
        }),
        now: () => NOW
      },
      { projectId: 'p1', externalId: 'schedule:s1:1', text: 'short', target: WECOM_CHAT }
    )
    const clean = makeStore()
    await writeBackScheduleNotice(
      {
        store: clean,
        adapters: () => ({
          canReceive: false,
          send: async () => ({ platformTruncated: false })
        }),
        now: () => NOW
      },
      { projectId: 'p1', externalId: 'schedule:s1:1', text: 'short', target: WECOM_CHAT }
    )
    // Mutation: record the note for every send regardless of the receipt → both counts go to 1.
    expect(cutNotes(silent)).toBe(0)
    expect(cutNotes(clean)).toBe(0)
  })

  it('merges platform-cut notes per source and window, so an outage is one row not a flood', async () => {
    const store = makeStore()
    const send = vi.fn(async () => ({ platformTruncated: true }))
    const cutNotes = (project = 'p1'): number =>
      store
        .listProjectEvents(project)
        .filter((event) => event.dedupeKey?.startsWith('im-platform-cut') === true).length
    await writeBackScheduleNotice(
      { store, adapters: () => ({ canReceive: false, send }), now: () => NOW },
      { projectId: 'p1', externalId: 'schedule:s1:1', text: 'first', target: WECOM_CHAT }
    )
    // NOW sits 800 s into its window, so the next second is still the same one.
    // Mutation: key the note per write-back instead of per window → this expect goes red, two rows
    // for one outage.
    await writeBackScheduleNotice(
      { store, adapters: () => ({ canReceive: false, send }), now: () => NOW + 1_000 },
      { projectId: 'p1', externalId: 'schedule:s2:1', text: 'second', target: WECOM_CHAT }
    )
    expect(cutNotes()).toBe(1)
    // Mutation: drop the source from the key → this expect goes red, one platform's outage hides
    // another's. recordFailure argues the same point for failures; a cut is per platform too.
    await writeBackScheduleNotice(
      { store, adapters: () => ({ canReceive: false, send }), now: () => NOW + 1_000 },
      { projectId: 'p1', externalId: 'schedule:s3:1', text: 'slack cut', target: SLACK_CHAT }
    )
    expect(cutNotes()).toBe(2)
    // Mutation: drop the window from the key → this expect goes red, a cut a day later is silent
    // because the outage already filed its one row.
    await writeBackScheduleNotice(
      { store, adapters: () => ({ canReceive: false, send }), now: () => NOW + 3_600_000 },
      { projectId: 'p1', externalId: 'schedule:s4:1', text: 'third', target: WECOM_CHAT }
    )
    expect(cutNotes()).toBe(3)
    // Another project's outage is its own row — but the key's project segment does not earn that.
    // The unique index already scopes dedupe by projectId, so dropping the segment from the key
    // (M24d) leaves every case green: the row is per project because the *event* is, not because of
    // how the key is spelled. The segment stays only so a dedupeKey reads for itself in the ledger.
    await writeBackScheduleNotice(
      { store, adapters: () => ({ canReceive: false, send }), now: () => NOW + 3_600_000 },
      { projectId: 'p2', externalId: 'schedule:s5:1', text: 'other project', target: WECOM_CHAT }
    )
    expect(cutNotes('p2')).toBe(1)
  })
})

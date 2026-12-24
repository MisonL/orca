import { describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../../shared/steward-m3-types'
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import { makeStore, NOW } from '../../router/runner.test-support'
import { thisBuildPrerequisites } from '../build-capabilities'
import {
  deliverImEvent,
  deliverImRejection,
  recoverPendingImDeliveries,
  type ImDeliverInput
} from './im-deliver'
import { createImChatRateGate } from './im-rate-gate'
import { makeImEvent, makeImIngressEvent, type ImEvent, type ImEventInput } from './im-types'

const CONNECTION: StewardImConnection = {
  id: 'conn-1',
  source: 'feishu',
  transport: 'feishu-long-connection',
  tenant: 'tenant-a',
  appId: 'app-1',
  credentialRef: 'cred-1',
  projects: [
    {
      projectId: 'p1',
      chats: ['chat-1'],
      allowFrom: [{ kind: 'feishu-open-id', value: 'ou-1' }]
    }
  ]
}

const BASE: ImEventInput = {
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
  messageAt: NOW,
  receivedAt: NOW
}

function event(over: Partial<ImEventInput> = {}): ImEvent {
  const made = makeImEvent({ ...BASE, ...over })
  if (made === null) {
    throw new Error('test event is invalid')
  }
  return made
}

function input(
  over: Partial<ImDeliverInput> = {}
): ImDeliverInput & { submitted: RouterTrigger[] } {
  const store = over.store ?? makeStore()
  store.upsertProject({ id: 'p1', worktreeId: 'r::/w', kind: 'git', permissionLevel: 'standard' })
  const submitted: RouterTrigger[] = []
  return {
    store,
    connections: [CONNECTION],
    capabilities: thisBuildPrerequisites,
    submit: (trigger) => {
      submitted.push(trigger)
    },
    rateGate: createImChatRateGate(),
    now: () => NOW,
    ...over,
    submitted
  }
}

describe('deliverImEvent', () => {
  it('records an admitted event once and hands it to the router', async () => {
    const context = input()
    const message = event()
    expect(await deliverImEvent(context, message)).toBe('accepted')
    expect(context.submitted).toHaveLength(1)
    expect(context.submitted[0]).toMatchObject({
      kind: 'external',
      source: 'im',
      projectId: 'p1',
      originKey: message.originKey,
      rawRef: { source: 'im', externalId: message.externalId }
    })
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      state: 'accepted',
      skipReason: null,
      projectId: 'p1'
    })
  })

  it('keeps the accepted event’s reply target for write-back', async () => {
    const context = input()
    const message = event({
      reply: {
        kind: 'callback',
        url: 'https://example.invalid/hook',
        expiresAt: NOW + 1_000,
        reusable: false
      }
    })
    await deliverImEvent(context, message)
    expect(context.store.getImReply(message.externalId)).toMatchObject({
      projectId: 'p1',
      source: 'feishu',
      expiresAt: NOW + 1_000,
      consumedAt: null
    })
    expect(
      JSON.parse(context.store.getImReply(message.externalId)?.targetJson ?? '{}')
    ).toMatchObject({ kind: 'callback', url: 'https://example.invalid/hook', reusable: false })
  })

  it('heals a missing reply sidecar when the platform replays the event', async () => {
    const context = input()
    const message = event({
      reply: {
        kind: 'callback',
        url: 'https://example.invalid/hook',
        expiresAt: NOW + 1_000,
        reusable: true
      }
    })
    // A crash between the trigger row and the sidecar write: the event is recorded, the target is not.
    context.store.recordTrigger({
      id: 'crashed',
      projectId: 'p1',
      source: 'im',
      externalId: message.externalId,
      originKey: message.originKey,
      summary: 'recorded before the sidecar write',
      state: { kind: 'accepted' },
      at: NOW
    })
    expect(context.store.getImReply(message.externalId)).toBeNull()
    expect(await deliverImEvent(context, message)).toBe('duplicate')
    expect(context.store.getImReply(message.externalId)?.targetJson).toContain('callback')
  })

  it('does not give a skipped event a reply target when the platform replays it', async () => {
    const context = input()
    const message = event({
      reply: {
        kind: 'callback',
        url: 'https://example.invalid/hook',
        expiresAt: NOW + 1_000,
        reusable: true
      }
    })
    context.store.recordTrigger({
      id: 'skipped',
      projectId: 'p1',
      source: 'im',
      externalId: message.externalId,
      originKey: message.originKey,
      summary: 'refused earlier',
      state: { kind: 'skipped', reason: 'rate-limited' },
      at: NOW
    })
    expect(await deliverImEvent(context, message)).toBe('duplicate')
    expect(context.store.getImReply(message.externalId)).toBeNull()
  })

  it('answers a replay as duplicate and does not submit twice', async () => {
    const context = input()
    const message = event()
    expect(await deliverImEvent(context, message)).toBe('accepted')
    expect(await deliverImEvent(context, message)).toBe('duplicate')
    expect(context.submitted).toHaveLength(1)
  })

  it('keeps a failed handoff durably pending and delivers it on the replay', async () => {
    const context = input()
    let fail = true
    const submit = vi.fn((trigger: RouterTrigger) => {
      context.submitted.push(trigger)
      if (fail) {
        throw new Error('database is locked')
      }
    })
    const message = event()
    expect(await deliverImEvent({ ...context, submit }, message)).toBe('accepted')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      state: 'delivery-pending'
    })
    fail = false
    expect(await deliverImEvent({ ...context, submit }, message)).toBe('accepted')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({ state: 'accepted' })
    expect(submit).toHaveBeenCalledTimes(2)
  })

  it('answers the platform after the durable record without waiting for the router draft', async () => {
    const context = input()
    let release = (): void => {}
    const draft = new Promise<void>((resolve) => {
      release = resolve
    })
    const submit = vi.fn(() => draft)
    const message = event()
    const answer = await Promise.race([
      deliverImEvent({ ...context, submit }, message),
      Promise.resolve('still-waiting-on-router')
    ])
    expect(answer).toBe('accepted')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      state: 'delivery-pending'
    })
    release()
    await Promise.resolve()
    await Promise.resolve()
    expect(context.store.getTrigger(message.externalId)).toMatchObject({ state: 'accepted' })
  })

  it('records a non-allow-listed sender and never submits', async () => {
    const context = input()
    const message = event({ from: { kind: 'feishu-open-id', value: 'ou-2' } })
    expect(await deliverImEvent(context, message)).toBe('blocked')
    expect(context.submitted).toHaveLength(0)
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'not-authorized'
    })
  })

  it('ends a blocked message quote on a whole character, not half of one', async () => {
    const context = input()
    const astral = '\u{1F600}'
    // The card quote cuts the incoming text at 80 units. Placing an astral character on that line
    // means a cut by units alone writes half a character into the note a person reads.
    const message = event({
      from: { kind: 'feishu-open-id', value: 'ou-2' },
      text: `${'x'.repeat(79)}${astral}${'y'.repeat(40)}`
    })
    expect(await deliverImEvent(context, message)).toBe('blocked')
    const note = context.store
      .listProjectEvents('p1')
      .find((row) => row.kind === 'decision-pending')
    const detail = String(JSON.parse(note?.payload ?? '{}').detail)
    expect(detail).toContain(`IM 消息「${'x'.repeat(79)}」到了`)
    expect(() => encodeURIComponent(detail)).not.toThrow()
  })

  it('does not let a different principal kind borrow an allow-list entry', async () => {
    const context = input()
    const message = event({ from: { kind: 'dingtalk-staff-id', value: 'ou-1' } })
    expect(await deliverImEvent(context, message)).toBe('blocked')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      skipReason: 'not-authorized'
    })
  })

  it('rate-limits the sixth message in one chat in one minute', async () => {
    const context = input()
    const results: string[] = []
    for (let index = 0; index < 6; index += 1) {
      results.push(await deliverImEvent(context, event({ messageId: `om-${index}` })))
    }
    expect(results).toEqual(['accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'blocked'])
    expect(context.submitted).toHaveLength(5)
    const sixth = event({ messageId: 'om-5' })
    expect(context.store.getTrigger(sixth.externalId)).toMatchObject({ skipReason: 'rate-limited' })
  })

  it('records a chat no project binds as project-unknown without a project row', async () => {
    const context = input()
    const message = event({ chat: { ...BASE.chat, chatId: 'chat-2' } })
    expect(await deliverImEvent(context, message)).toBe('blocked')
    expect(context.submitted).toHaveLength(0)
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      projectId: '',
      state: 'skipped',
      skipReason: 'project-unknown'
    })
  })

  it('records a tenant no connection owns as project-unknown', async () => {
    const context = input()
    const message = event({ chat: { ...BASE.chat, tenant: 'tenant-b' } })
    expect(await deliverImEvent(context, message)).toBe('blocked')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      skipReason: 'project-unknown'
    })
  })

  it('refuses to dispatch when a prerequisite is missing', async () => {
    const context = input({ capabilities: () => ({ known: true, available: new Set() }) })
    const message = event()
    expect(await deliverImEvent(context, message)).toBe('blocked')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      skipReason: 'prerequisite-missing'
    })
  })
})

describe('deliverImRejection', () => {
  it('records an unsupported content delivery under its platform identity', async () => {
    const context = input()
    const rejected = makeImIngressEvent({ ...BASE, contentKind: 'image' })
    if (!('kind' in rejected) || rejected.kind !== 'rejected') {
      throw new Error('test delivery should be rejected')
    }
    expect(await deliverImRejection(context, rejected)).toBe('blocked')
    expect(context.submitted).toHaveLength(0)
    const rows = context.store.listTriggersByOrigin('p1', 'im:tenant-a:app-1:feishu:chat-1:th-1')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      state: 'skipped',
      skipReason: 'unsupported-content',
      projectId: 'p1'
    })
  })

  it('records a missing identity under a local id instead of dropping it', async () => {
    const store = makeStore()
    const record = vi.spyOn(store, 'recordTrigger')
    const context = input({
      store,
      connections: [{ ...CONNECTION, tenant: '' }]
    })
    const rejected = makeImIngressEvent({ ...BASE, chat: { ...BASE.chat, tenant: '' } })
    if (!('kind' in rejected) || rejected.kind !== 'rejected') {
      throw new Error('test delivery should be rejected')
    }
    expect(await deliverImRejection(context, rejected)).toBe('blocked')
    const [recorded] = record.mock.calls[0]
    expect(recorded.externalId).toMatch(/^local:/)
    expect(recorded.originKey).toMatch(/^local:/)
    expect(recorded.state).toEqual({ kind: 'skipped', reason: 'identity-missing' })
  })
})

describe('recoverPendingImDeliveries', () => {
  it('resubmits every pending IM trigger and marks it accepted', async () => {
    const store = makeStore()
    store.recordTrigger({
      id: 'trigger-1',
      projectId: 'p1',
      source: 'im',
      externalId: 'im:tenant-a:app-1:feishu:chat-1:th-1:om-recover',
      originKey: 'im:tenant-a:app-1:feishu:chat-1:th-1',
      summary: 'recover me',
      state: { kind: 'delivery-pending' },
      at: NOW
    })
    const submitted: RouterTrigger[] = []
    const count = await recoverPendingImDeliveries({
      store,
      submit: (trigger) => {
        submitted.push(trigger)
      }
    })
    expect(count).toBe(1)
    expect(submitted[0]).toMatchObject({
      kind: 'external',
      id: 'im:tenant-a:app-1:feishu:chat-1:th-1:om-recover',
      source: 'im'
    })
    expect(store.getTrigger('im:tenant-a:app-1:feishu:chat-1:th-1:om-recover')?.state).toBe(
      'accepted'
    )
  })

  it('leaves a row pending when the resubmit still fails', async () => {
    const store = makeStore()
    store.recordTrigger({
      id: 'trigger-1',
      projectId: 'p1',
      source: 'im',
      externalId: 'im:tenant-a:app-1:feishu:chat-1:th-1:om-stuck',
      originKey: 'im:tenant-a:app-1:feishu:chat-1:th-1',
      summary: 'still stuck',
      state: { kind: 'delivery-pending' },
      at: NOW
    })
    const count = await recoverPendingImDeliveries({
      store,
      submit: () => {
        throw new Error('still locked')
      }
    })
    expect(count).toBe(0)
    expect(store.getTrigger('im:tenant-a:app-1:feishu:chat-1:th-1:om-stuck')?.state).toBe(
      'delivery-pending'
    )
  })
})

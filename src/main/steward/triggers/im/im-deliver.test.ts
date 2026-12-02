import { describe, expect, it } from 'vitest'
import type { RouterTrigger } from '../../../../shared/steward-m3-types'
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import { makeStore, NOW } from '../../router/runner.test-support'
import { thisBuildPrerequisites } from '../build-capabilities'
import { deliverImEvent, type ImDeliverInput } from './im-deliver'
import { createImChatRateGate } from './im-rate-gate'
import { makeImEvent, type ImEventInput } from './im-types'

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
  receivedAt: NOW
}

function event(over: Partial<ImEventInput> = {}) {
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
    submit: (trigger) => submitted.push(trigger),
    rateGate: createImChatRateGate(),
    now: () => NOW,
    ...over,
    submitted
  }
}

describe('deliverImEvent', () => {
  it('records an admitted event once and hands it to the router', () => {
    const context = input()
    const message = event()
    expect(deliverImEvent(context, message)).toBe('accepted')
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

  it('answers a replay as duplicate and does not submit twice', () => {
    const context = input()
    const message = event()
    expect(deliverImEvent(context, message)).toBe('accepted')
    expect(deliverImEvent(context, message)).toBe('duplicate')
    expect(context.submitted).toHaveLength(1)
  })

  it('records a non-allow-listed sender and never submits', () => {
    const context = input()
    const message = event({ from: { kind: 'feishu-open-id', value: 'ou-2' } })
    expect(deliverImEvent(context, message)).toBe('blocked')
    expect(context.submitted).toHaveLength(0)
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'not-authorized'
    })
  })

  it('does not let a different principal kind borrow an allow-list entry', () => {
    const context = input()
    const message = event({ from: { kind: 'dingtalk-staff-id', value: 'ou-1' } })
    expect(deliverImEvent(context, message)).toBe('blocked')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      skipReason: 'not-authorized'
    })
  })

  it('rate-limits the sixth message in one chat in one minute', () => {
    const context = input()
    const results = Array.from({ length: 6 }, (_, index) =>
      deliverImEvent(context, event({ messageId: `om-${index}` }))
    )
    expect(results).toEqual(['accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'blocked'])
    expect(context.submitted).toHaveLength(5)
    const sixth = event({ messageId: 'om-5' })
    expect(context.store.getTrigger(sixth.externalId)).toMatchObject({ skipReason: 'rate-limited' })
  })

  it('records a chat no project binds as project-unknown without a project row', () => {
    const context = input()
    const message = event({ chat: { ...BASE.chat, chatId: 'chat-2' } })
    expect(deliverImEvent(context, message)).toBe('blocked')
    expect(context.submitted).toHaveLength(0)
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      projectId: '',
      state: 'skipped',
      skipReason: 'project-unknown'
    })
  })

  it('records a tenant no connection owns as project-unknown', () => {
    const context = input()
    const message = event({ chat: { ...BASE.chat, tenant: 'tenant-b' } })
    expect(deliverImEvent(context, message)).toBe('blocked')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      skipReason: 'project-unknown'
    })
  })

  it('refuses to dispatch when a prerequisite is missing', () => {
    const context = input({ capabilities: () => ({ known: true, available: new Set() }) })
    const message = event()
    expect(deliverImEvent(context, message)).toBe('blocked')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      skipReason: 'prerequisite-missing'
    })
  })
})

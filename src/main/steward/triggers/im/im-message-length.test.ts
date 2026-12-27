import { describe, expect, it } from 'vitest'
import type { RouterTrigger } from '../../../../shared/steward-m3-types'
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import { makeStore, NOW } from '../../router/runner.test-support'
import { thisBuildPrerequisites } from '../build-capabilities'
import { deliverImEvent, type ImDeliverInput } from './im-deliver'
import { createImChatRateGate } from './im-rate-gate'
import { makeImEvent, type ImEvent, type ImEventInput } from './im-types'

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

/**
 * Q-M5-7 (12-27): an IM message over 2048 UTF-8 bytes is refused (`skipped: message-too-long`),
 * not truncated — the bound is the tightest platform's own text limit (WeCom, official doc), and the
 * card names the size so the sender can split the message.
 */
describe('the IM message length bound', () => {
  it('admits a message of exactly 2048 bytes', async () => {
    const context = input()
    const message = event({ text: 'a'.repeat(2048) })
    expect(await deliverImEvent(context, message)).toBe('accepted')
    expect(context.submitted).toHaveLength(1)
  })

  it('refuses 2049 bytes with message-too-long, submits nothing, and quotes the size', async () => {
    const context = input()
    const message = event({ text: 'a'.repeat(2049) })
    expect(await deliverImEvent(context, message)).toBe('blocked')
    expect(context.submitted).toHaveLength(0)
    const row = context.store.getTrigger(message.externalId)
    expect(row).toMatchObject({ state: 'skipped', skipReason: 'message-too-long' })
    const cards = context.store
      .listProjectEvents('p1')
      .filter((projectEvent) => projectEvent.kind === 'decision-pending')
    expect(cards).toHaveLength(1)
    expect(cards[0].payload).toContain('2049')
    expect(cards[0].payload).toContain('2048')
  })

  it('measures bytes, not UTF-16 code units: 700 CJK characters are 2100 bytes and refused', async () => {
    const context = input()
    // 700 code units would pass a code-unit bound; the bytes are what WeCom counts.
    const message = event({ text: '汉'.repeat(700) })
    expect(await deliverImEvent(context, message)).toBe('blocked')
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'message-too-long'
    })
  })

  it('keeps the refused row bounded instead of storing the oversized text', async () => {
    const context = input()
    const message = event({ text: 'a'.repeat(5000) })
    await deliverImEvent(context, message)
    const row = context.store.getTrigger(message.externalId)
    if (row === null) {
      throw new Error('the refusal wrote no trigger row')
    }
    expect(row.summary.length).toBeLessThan(300)
    expect(row.summary).toContain('5000')
  })

  it('lets the per-chat rate share answer first, so a flood still trips rate-limited', async () => {
    const context = input()
    for (let index = 0; index < 5; index += 1) {
      const admitted = event({ messageId: `om-short-${index}`, text: 'short' })
      expect(await deliverImEvent(context, admitted)).toBe('accepted')
    }
    const sixth = event({ messageId: 'om-too-long', text: 'a'.repeat(3000) })
    await deliverImEvent(context, sixth)
    expect(context.store.getTrigger(sixth.externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'rate-limited'
    })
  })

  it('reports an unauthorized sender before the length, and names that reason', async () => {
    const context = input()
    const message = event({
      text: 'a'.repeat(3000),
      from: { kind: 'feishu-open-id', value: 'ou-stranger' }
    })
    await deliverImEvent(context, message)
    expect(context.store.getTrigger(message.externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'not-authorized'
    })
  })
})

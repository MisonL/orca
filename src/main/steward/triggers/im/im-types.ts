/**
 * The IM event contract (M4 §5.3): what one platform delivery must say about itself before the
 * delivery pipeline may record it, and what a reply address may be.
 *
 * Adapters own the platform protocol; this file owns the normalized shape every adapter must
 * produce. Nothing here talks to a network or a ledger — `im-deliver.ts` does that.
 */
import type { ImPrincipalKind as SharedImPrincipalKind } from '../../../../shared/steward-settings-types'
import { imExternalId, imOriginKey, type ImOrigin } from '../origin-keys'

export type ImSource = 'feishu' | 'slack' | 'wecom' | 'dingtalk'

/** Re-exported so callers need only this module for the event contract. */
export type ImPrincipalKind = SharedImPrincipalKind

export type ImPrincipal = { kind: ImPrincipalKind; value: string }

export type ImChat = {
  tenant: string
  appId: string
  source: ImSource
  chatId: string
  /** Feishu thread_id / Slack thread_ts; absent means the platform has no thread. */
  threadId?: string
}

/** Where a write-back may go: a sustainable chat, a one-shot callback URL, or nowhere. */
export type ImReplyTarget =
  | { kind: 'chat'; chat: ImChat }
  | { kind: 'callback'; url: string; expiresAt: number; reusable: boolean }
  | { kind: 'none' }

export type ImEvent = {
  source: ImSource
  externalId: string
  originKey: string
  projectHint: string | null
  text: string
  from: ImPrincipal
  chat: ImChat
  reply: ImReplyTarget
  receivedAt: number
}

export type ImAck = 'accepted' | 'duplicate' | 'blocked'

export type ImIngressHandlers = {
  /**
   * The adapter must not acknowledge the platform until this resolves. It resolves only after the
   * event is durably recorded (or a duplicate is recognized), so a crash after the platform's
   * success response cannot lose the event.
   */
  onEvent: (event: ImEvent) => Promise<ImAck>
}

export type ImAdapterHandle = { stop(): Promise<void> }

export type ReceivingImAdapter = {
  canReceive: true
  start(handlers: ImIngressHandlers): Promise<ImAdapterHandle>
  send(target: ImReplyTarget, text: string): Promise<void>
}

export type SendOnlyImAdapter = {
  canReceive: false
  send(target: ImReplyTarget, text: string): Promise<void>
}

export type ImAdapter = ReceivingImAdapter | SendOnlyImAdapter

export type ImEventInput = {
  messageId: string
  text: string
  from: ImPrincipal
  chat: ImChat
  reply: ImReplyTarget
  projectHint?: string | null
  receivedAt: number
}

/** The platform's own day, not the process machine's: a chat with no thread buckets by this day. */
export function imDayBucket(at: number, timeZone = 'Asia/Shanghai'): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(at))
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((candidate) => candidate.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

/**
 * Normalize one adapter delivery, or refuse it: an event missing tenant/app/bot/chat/principal
 * cannot be keyed without merging someone else's work, so it never reaches the ledger.
 */
export function makeImEvent(input: ImEventInput): ImEvent | null {
  const tenant = nonEmpty(input.chat.tenant)
  const appId = nonEmpty(input.chat.appId)
  const chatId = nonEmpty(input.chat.chatId)
  const messageId = nonEmpty(input.messageId)
  const principal = nonEmpty(input.from.value)
  if (
    tenant === null ||
    appId === null ||
    chatId === null ||
    messageId === null ||
    principal === null ||
    !Number.isFinite(input.receivedAt)
  ) {
    return null
  }
  const thread = nonEmpty(input.chat.threadId ?? '') ?? imDayBucket(input.receivedAt)
  const chat: ImChat = {
    tenant,
    appId,
    source: input.chat.source,
    chatId,
    ...(input.chat.threadId === undefined ? {} : { threadId: input.chat.threadId })
  }
  const origin: ImOrigin = {
    tenant,
    appId,
    source: input.chat.source,
    chat: chatId,
    thread
  }
  return {
    source: input.chat.source,
    externalId: imExternalId(origin, messageId),
    originKey: imOriginKey(origin),
    projectHint: input.projectHint ?? null,
    text: input.text,
    from: { kind: input.from.kind, value: principal },
    chat,
    reply: input.reply,
    receivedAt: input.receivedAt
  }
}

function nonEmpty(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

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
  | {
      kind: 'callback'
      url: string
      expiresAt: number
      reusable: boolean
      /**
       * The conversation the callback came from, when the platform also has a sustainable channel
       * there: DingTalk's robot API after the session webhook expires (§5.3 7H).
       */
      chat?: ImChat
    }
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
  /** When the platform created the message; stable across redeliveries and used for the day bucket. */
  messageAt: number
  /** When this process received the delivery; used for the ledger clock and the rate gate. */
  receivedAt: number
}

/** Why an adapter could not produce a complete event; recorded instead of silently dropped. */
export type ImRejectionReason = 'identity-missing' | 'unsupported-content'

export type ImRejection = {
  kind: 'rejected'
  reason: ImRejectionReason
  source: ImSource
  messageId: string | null
  text: string
  from: ImPrincipal | null
  chat: ImChat
  /** The platform's message creation time; used for the day bucket. */
  messageAt: number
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
  /** A delivery that cannot become an event is still recorded, then acknowledged. */
  onRejected: (rejection: ImRejection) => Promise<ImAck>
}

export type ImAdapterHandle = { stop(): Promise<void> }

/**
 * What an adapter may report about a send that the platform accepted. `platformTruncated` means the
 * platform cut the text it was given — which D-M5-16's own bound should make unreachable, so it is
 * evidence that our measurement was wrong rather than that the sender chose to cut. Adapters that
 * have no such answer return nothing; only a platform that reports it in its response can set it.
 */
export type ImSendReceipt = { platformTruncated: boolean }

export type ReceivingImAdapter = {
  canReceive: true
  start(handlers: ImIngressHandlers): Promise<ImAdapterHandle>
  send(target: ImReplyTarget, text: string): Promise<ImSendReceipt | void>
}

export type SendOnlyImAdapter = {
  canReceive: false
  send(target: ImReplyTarget, text: string): Promise<ImSendReceipt | void>
}

export type ImAdapter = ReceivingImAdapter | SendOnlyImAdapter

export type ImEventContent = 'text' | 'image' | 'voice' | 'file' | 'video' | 'mixed'

export type ImEventInput = {
  messageId: string
  text: string
  /** Defaults to `text`; any other content is rejected as `unsupported-content` in this version. */
  contentKind?: ImEventContent
  from: ImPrincipal
  chat: ImChat
  reply: ImReplyTarget
  projectHint?: string | null
  /** The platform's message creation time, not the local receipt time. */
  messageAt: number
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
 * Normalize one text delivery, or refuse it: an event missing tenant/app/bot/chat/principal cannot
 * be keyed without merging someone else's work, so it never reaches the ledger.
 *
 * The day bucket uses `messageAt` (the platform's creation time), never `receivedAt`: the same
 * message redelivered after local midnight must keep one key.
 */
export function makeImEvent(input: ImEventInput): ImEvent | null {
  const tenant = nonEmpty(input.chat.tenant)
  const appId = nonEmpty(input.chat.appId)
  const chatId = nonEmpty(input.chat.chatId)
  const messageId = nonEmpty(input.messageId)
  const principal = nonEmpty(input.from.value)
  if (
    (input.contentKind ?? 'text') !== 'text' ||
    tenant === null ||
    appId === null ||
    chatId === null ||
    messageId === null ||
    principal === null ||
    !Number.isFinite(input.messageAt) ||
    !Number.isFinite(input.receivedAt)
  ) {
    return null
  }
  const thread = nonEmpty(input.chat.threadId ?? '') ?? imDayBucket(input.messageAt)
  const chat: ImChat = {
    tenant,
    appId,
    source: input.chat.source,
    chatId,
    ...(nonEmpty(input.chat.threadId ?? '') === null ? {} : { threadId: input.chat.threadId })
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
    messageAt: input.messageAt,
    receivedAt: input.receivedAt
  }
}

/**
 * The adapter-facing entry point: a complete text event, or a rejection that still carries enough
 * identity to be recorded. Missing identity wins over unsupported content, because it cannot be
 * keyed at all.
 */
export function makeImIngressEvent(input: ImEventInput): ImEvent | ImRejection {
  const event = makeImEvent(input)
  if (event !== null) {
    return event
  }
  const identityComplete =
    nonEmpty(input.chat.tenant) !== null &&
    nonEmpty(input.chat.appId) !== null &&
    nonEmpty(input.chat.chatId) !== null &&
    nonEmpty(input.messageId) !== null &&
    nonEmpty(input.from.value) !== null &&
    Number.isFinite(input.messageAt)
  const reason: ImRejectionReason =
    identityComplete && (input.contentKind ?? 'text') !== 'text'
      ? 'unsupported-content'
      : 'identity-missing'
  const principal = nonEmpty(input.from.value)
  return {
    kind: 'rejected',
    reason,
    source: input.chat.source,
    messageId: nonEmpty(input.messageId),
    text: input.text,
    from: principal === null ? null : { kind: input.from.kind, value: principal },
    chat: {
      tenant: input.chat.tenant,
      appId: input.chat.appId,
      source: input.chat.source,
      chatId: input.chat.chatId,
      ...(input.chat.threadId === undefined ? {} : { threadId: input.chat.threadId })
    },
    messageAt: input.messageAt,
    receivedAt: input.receivedAt
  }
}

function nonEmpty(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

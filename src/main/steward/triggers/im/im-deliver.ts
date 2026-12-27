/**
 * What an IM delivery does with one normalized event (M4 §5.3): resolve which project the chat
 * belongs to, apply the allow-list and the per-chat share, record the admission verdict, and hand an
 * admitted event to the router.
 *
 * This is the only place an IM event becomes a trigger. Adapters never call the router, and the
 * ledger write happens before the adapter acknowledges the platform.
 *
 * An accepted event is first recorded as `delivery-pending`; only a resolved `submit` turns it into
 * `accepted`. A process that dies, or a router that rejects the handoff, leaves a row the recovery
 * sweep can resubmit — an accepted row with no router decision would otherwise lose the event.
 */
import { randomUUID } from 'node:crypto'
import type { RouterTrigger } from '../../../../shared/steward-m3-types'
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import { sliceAtCodeUnitLimit } from '../../../../shared/surrogate-safe-text-slice'
import { emitStewardChanged } from '../../ledger/change-notifier'
import type { LedgerStore } from '../../ledger/store'
import type { StewardTriggerRow } from '../../ledger/store-triggers'
import { admitEvent, IM_CHAT_EVENTS_PER_MINUTE, IM_MESSAGE_MAX_UTF8_BYTES } from '../admission'
import { imExternalId, imOriginKey, type ImOrigin } from '../origin-keys'
import type { AvailablePrerequisites, ExternalEventState } from '../trigger-model'
import type { ImAck, ImEvent, ImRejection } from './im-types'
import { imDayBucket } from './im-types'
import type { ImChatRateGate } from './im-rate-gate'

export type ImDeliverInput = {
  store: LedgerStore
  connections: StewardImConnection[]
  capabilities: () => AvailablePrerequisites
  submit: (trigger: RouterTrigger) => Promise<unknown> | void
  rateGate: ImChatRateGate
  now: () => number
}

export async function deliverImEvent(input: ImDeliverInput, event: ImEvent): Promise<ImAck> {
  // A replay is answered before it consumes the chat's share: the platform may redeliver after a
  // reconnect, and a duplicate must not crowd out a new message. A row still pending delivery is
  // retried, not called a duplicate: the earlier handoff never completed.
  const existing = input.store.getTrigger(event.externalId)
  if (existing !== null) {
    // A crash between the trigger row and its sidecar leaves an accepted event with nowhere to
    // answer. The platform's replay is the one chance to heal that without a second judgement —
    // but a skipped or merged event never had a write-back path, so it must not gain one.
    if (existing.state === 'accepted' || existing.state === 'delivery-pending') {
      saveReplyTarget(input.store, event, existing.projectId)
    }
    return existing.state === 'delivery-pending' ? submitPending(input, existing) : 'duplicate'
  }
  const resolved = resolveBinding(input.connections, event.chat)
  const projectId = resolved?.binding.projectId ?? ''
  const projectKnown =
    resolved !== undefined && input.store.getProject(resolved.binding.projectId) !== null
  const senderAllowed =
    resolved?.binding.allowFrom.some(
      (allowed) => allowed.kind === event.from.kind && allowed.value === event.from.value
    ) ?? false

  // Only an event that passed project and sender checks consumes the share; an unauthorized sender
  // cannot burn a legitimate chat's quota.
  let chatEventsThisMinute = 0
  if (projectKnown && senderAllowed) {
    const underShare = input.rateGate.allow(rateKeyOf(event), event.receivedAt)
    chatEventsThisMinute = underShare ? 0 : IM_CHAT_EVENTS_PER_MINUTE
  }

  const messageBytes = Buffer.byteLength(event.text, 'utf8')
  const admitted = admitEvent({
    projectKnown,
    senderAllowed,
    chatEventsThisMinute,
    messageBytes,
    available: input.capabilities(),
    // Merging is the router's decision; the delivery does not look up task ids.
    inFlightTaskId: null
  })
  // Q-M5-7: an oversized message keeps a bounded digest, whichever gate answered first — an
  // unauthorized or rate-limited sender must not be able to fill a trigger row with the full text.
  const summary =
    messageBytes > IM_MESSAGE_MAX_UTF8_BYTES
      ? refusedSummaryOf(event.text, messageBytes)
      : summaryOf(event.text)
  if (admitted.state.kind !== 'accepted') {
    const recorded = input.store.recordTrigger({
      id: randomUUID(),
      projectId,
      source: 'im',
      externalId: event.externalId,
      originKey: event.originKey,
      summary,
      state: admitted.state,
      at: event.receivedAt
    })
    if (!recorded.recorded) {
      return 'duplicate'
    }
    if (projectKnown) {
      reportBlocked(projectId, event.text, admitted.state, input)
    }
    return 'blocked'
  }

  // One transaction: an accepted event and the place its answer goes must not be separable by a
  // crash, or the platform's replay would resubmit an event whose target is already lost.
  const recorded = input.store.recordImTrigger(
    {
      id: randomUUID(),
      projectId,
      source: 'im',
      externalId: event.externalId,
      originKey: event.originKey,
      summary,
      state: { kind: 'delivery-pending' },
      at: event.receivedAt
    },
    event.reply.kind === 'none'
      ? null
      : {
          externalId: event.externalId,
          projectId,
          source: event.source,
          targetJson: JSON.stringify(event.reply),
          createdAt: event.receivedAt,
          expiresAt: event.reply.kind === 'callback' ? event.reply.expiresAt : null
        }
  )
  if (!recorded.recorded) {
    return 'duplicate'
  }
  const row = input.store.getTrigger(event.externalId)
  return submitPending(input, row ?? pendingRow(event, projectId, summary))
}

/**
 * A delivery with no complete identity is still recorded, not dropped: an operator needs to see the
 * malformed or unsupported message. Complete identities use the platform keys (so a replay is a
 * duplicate); incomplete ones get a local diagnostic id.
 */
export async function deliverImRejection(
  input: ImDeliverInput,
  rejection: ImRejection
): Promise<ImAck> {
  const identity = rejectionIdentity(rejection)
  const projectId =
    identity === null
      ? ''
      : (resolveBinding(input.connections, identity.chat)?.binding.projectId ?? '')
  const projectKnown =
    identity !== null && projectId !== '' && input.store.getProject(projectId) !== null
  const state: ExternalEventState = { kind: 'skipped', reason: rejection.reason }
  const localId = `local:${randomUUID()}`
  const rejectionBytes = Buffer.byteLength(rejection.text, 'utf8')
  const recorded = input.store.recordTrigger({
    id: randomUUID(),
    projectId,
    source: 'im',
    externalId: identity?.externalId ?? localId,
    originKey: identity?.originKey ?? localId,
    summary:
      rejectionBytes > IM_MESSAGE_MAX_UTF8_BYTES
        ? refusedSummaryOf(rejection.text, rejectionBytes)
        : summaryOf(rejection.text),
    state,
    at: rejection.receivedAt
  })
  if (!recorded.recorded) {
    return 'duplicate'
  }
  if (projectKnown) {
    reportBlocked(projectId, rejection.text, state, input)
  }
  return 'blocked'
}

/** Re-submit every trigger that was recorded but never accepted by the router. */
export async function recoverPendingImDeliveries(input: {
  store: LedgerStore
  submit: (trigger: RouterTrigger) => Promise<unknown> | void
}): Promise<number> {
  let delivered = 0
  for (const row of input.store.listUndeliveredTriggers('im')) {
    try {
      await input.submit(triggerOfRow(row))
      input.store.markTriggerDelivered(row.externalId)
      delivered += 1
    } catch (error) {
      console.error('[steward] pending IM trigger delivery will be retried:', error)
    }
  }
  if (delivered > 0) {
    console.info(`[steward] delivered ${String(delivered)} pending IM trigger(s)`)
  }
  return delivered
}

/**
 * Record where an answer may go, once. A replay keeps whatever was consumed: re-writing the target
 * must not resurrect a one-time callback a person already used.
 */
function saveReplyTarget(store: LedgerStore, event: ImEvent, projectId: string): void {
  if (event.reply.kind === 'none' || store.getImReply(event.externalId) !== null) {
    return
  }
  store.saveImReply({
    externalId: event.externalId,
    projectId,
    source: event.source,
    targetJson: JSON.stringify(event.reply),
    createdAt: event.receivedAt,
    expiresAt: event.reply.kind === 'callback' ? event.reply.expiresAt : null
  })
}

function submitPending(input: ImDeliverInput, row: StewardTriggerRow): ImAck {
  const trigger = triggerOfRow(row)
  let outcome: Promise<unknown> | void
  try {
    outcome = input.submit(trigger)
  } catch (error) {
    // The row is durably pending; recovery retries it, and the platform has already been (or is
    // about to be) acknowledged. Never throw back into the adapter.
    console.error('[steward] IM trigger recorded but router delivery failed:', error)
    return 'accepted'
  }
  if (outcome !== undefined) {
    // The platform's ack must not wait for the router to draft: the pending row already makes the
    // handoff durable, so mark it accepted when — and only when — the router takes it.
    void outcome.then(
      () => {
        input.store.markTriggerDelivered(row.externalId)
      },
      (error: unknown) => {
        console.error('[steward] IM trigger recorded but router delivery failed:', error)
      }
    )
  } else {
    input.store.markTriggerDelivered(row.externalId)
  }
  return 'accepted'
}

function triggerOfRow(row: StewardTriggerRow): RouterTrigger {
  return {
    kind: 'external',
    id: row.externalId,
    projectId: row.projectId,
    source: 'im',
    summary: row.summary,
    rawRef: { source: 'im', externalId: row.externalId },
    plannedAt: null,
    originKey: row.originKey
  }
}

function pendingRow(event: ImEvent, projectId: string, summary: string): StewardTriggerRow {
  return {
    id: event.externalId,
    projectId,
    source: 'im',
    externalId: event.externalId,
    originKey: event.originKey,
    summary,
    state: 'delivery-pending',
    skipReason: null,
    at: event.receivedAt
  }
}

function resolveBinding(
  connections: StewardImConnection[],
  chat: { tenant: string; appId: string; source: string; chatId: string }
):
  | { connection: StewardImConnection; binding: StewardImConnection['projects'][number] }
  | undefined {
  const connection = connections.find(
    (candidate) =>
      candidate.source === chat.source &&
      candidate.tenant === chat.tenant &&
      candidate.appId === chat.appId
  )
  const binding = connection?.projects.find((project) => project.chats.includes(chat.chatId))
  return connection !== undefined && binding !== undefined ? { connection, binding } : undefined
}

function rejectionIdentity(rejection: ImRejection): {
  chat: { tenant: string; appId: string; source: string; chatId: string }
  externalId: string
  originKey: string
} | null {
  if (rejection.messageId === null || rejection.from === null) {
    return null
  }
  if (!Number.isFinite(rejection.messageAt)) {
    return null
  }
  const tenant = rejection.chat.tenant.trim()
  const appId = rejection.chat.appId.trim()
  const chatId = rejection.chat.chatId.trim()
  if (tenant === '' || appId === '' || chatId === '') {
    return null
  }
  const origin: ImOrigin = {
    tenant,
    appId,
    source: rejection.source,
    chat: chatId,
    thread: rejection.chat.threadId?.trim() || imDayBucket(rejection.messageAt)
  }
  return {
    chat: { tenant, appId, source: rejection.source, chatId },
    externalId: imExternalId(origin, rejection.messageId),
    originKey: imOriginKey(origin)
  }
}

function rateKeyOf(event: ImEvent): string {
  return [event.chat.tenant, event.chat.appId, event.chat.source, event.chat.chatId].join('|')
}

function summaryOf(text: string): string {
  return text.trim() === '' ? '(empty IM message)' : text.trim()
}

/**
 * Q-M5-7: what an oversized message keeps in its trigger row, whichever gate refused it. The full
 * text is not stored — a bound that let the message fill the ledger would protect the dispatch and
 * nothing else — but the size and a short quote stay, so the sender can be told what to split.
 */
function refusedSummaryOf(text: string, bytes: number): string {
  const quote = sliceAtCodeUnitLimit(text.trim(), BLOCKED_QUOTE_UNITS)
  return `(too long: ${bytes} bytes, limit ${IM_MESSAGE_MAX_UTF8_BYTES}) ${quote}`
}

/** How much of the incoming message a blocked-delivery card quotes (batch-98: cut on a boundary). */
const BLOCKED_QUOTE_UNITS = 80

/** One card per project per reason: a misconfigured chat must not write a card per message. */
function reportBlocked(
  projectId: string,
  text: string,
  state: ExternalEventState,
  input: ImDeliveryReporter
): void {
  const reason = state.kind === 'skipped' ? state.reason : state.kind
  // Q-M5-7: the length refusal is the one blocked reason a sender can act on, so name both sizes.
  const sizeHint =
    reason === 'message-too-long'
      ? `；消息 ${Buffer.byteLength(text, 'utf8')} 字节，上限 ${IM_MESSAGE_MAX_UTF8_BYTES} 字节，拆短后重发即可`
      : ''
  const wrote = input.store.appendProjectEventOnce({
    projectId,
    kind: 'decision-pending',
    dedupeKey: `im-blocked:${projectId}:${reason}`,
    payload: JSON.stringify({
      detail: `IM 消息「${sliceAtCodeUnitLimit(text, BLOCKED_QUOTE_UNITS)}」到了，但没有派发（原因：${reason}${sizeHint}）。`
    }),
    at: input.now()
  })
  if (wrote) {
    emitStewardChanged('decision', projectId)
  }
}

type ImDeliveryReporter = Pick<ImDeliverInput, 'store' | 'now'>

/**
 * What an IM delivery does with one normalized event (M4 §5.3): resolve which project the chat
 * belongs to, apply the allow-list and the per-chat share, record the admission verdict, and hand an
 * admitted event to the router.
 *
 * This is the only place an IM event becomes a trigger. Adapters never call the router, and the
 * ledger write happens before the adapter acknowledges the platform.
 */
import { randomUUID } from 'node:crypto'
import type { RouterTrigger } from '../../../../shared/steward-m3-types'
import type { StewardImConnection } from '../../../../shared/steward-settings-types'
import { emitStewardChanged } from '../../ledger/change-notifier'
import type { LedgerStore } from '../../ledger/store'
import { admitEvent, IM_CHAT_EVENTS_PER_MINUTE } from '../admission'
import type { AvailablePrerequisites, ExternalEventState } from '../trigger-model'
import type { ImAck, ImEvent } from './im-types'
import type { ImChatRateGate } from './im-rate-gate'

export type ImDeliverInput = {
  store: LedgerStore
  connections: StewardImConnection[]
  capabilities: () => AvailablePrerequisites
  submit: (trigger: RouterTrigger) => void
  rateGate: ImChatRateGate
  now: () => number
}

export function deliverImEvent(input: ImDeliverInput, event: ImEvent): ImAck {
  // A replay is answered before it consumes the chat's share: the platform may redeliver after a
  // reconnect, and a duplicate must not crowd out a new message.
  if (input.store.getTrigger(event.externalId) !== null) {
    return 'duplicate'
  }
  const connection = connectionOf(input.connections, event)
  const binding = connection?.projects.find((project) => project.chats.includes(event.chat.chatId))
  const projectId = binding?.projectId ?? ''
  const projectKnown = binding !== undefined && input.store.getProject(binding.projectId) !== null
  const senderAllowed =
    binding?.allowFrom.some(
      (allowed) => allowed.kind === event.from.kind && allowed.value === event.from.value
    ) ?? false

  // Only an event that passed project and sender checks consumes the share; an unauthorized sender
  // cannot burn a legitimate chat's quota.
  let chatEventsThisMinute = 0
  if (projectKnown && senderAllowed) {
    const underShare = input.rateGate.allow(rateKeyOf(event), event.receivedAt)
    chatEventsThisMinute = underShare ? 0 : IM_CHAT_EVENTS_PER_MINUTE
  }

  const admitted = admitEvent({
    projectKnown,
    senderAllowed,
    chatEventsThisMinute,
    available: input.capabilities(),
    // Merging is the router's decision; the delivery does not look up task ids.
    inFlightTaskId: null
  })
  const summary = event.text.trim() === '' ? '(empty IM message)' : event.text.trim()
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
  if (admitted.state.kind !== 'accepted') {
    if (projectKnown) {
      reportBlocked(projectId, event, admitted.state, input)
    }
    return 'blocked'
  }
  input.submit({
    kind: 'external',
    id: event.externalId,
    projectId,
    source: 'im',
    summary,
    rawRef: { source: 'im', externalId: event.externalId },
    plannedAt: null,
    originKey: event.originKey
  })
  return 'accepted'
}

function connectionOf(
  connections: StewardImConnection[],
  event: ImEvent
): StewardImConnection | undefined {
  return connections.find(
    (connection) =>
      connection.source === event.source &&
      connection.tenant === event.chat.tenant &&
      connection.appId === event.chat.appId
  )
}

function rateKeyOf(event: ImEvent): string {
  return [event.chat.tenant, event.chat.appId, event.chat.source, event.chat.chatId].join('|')
}

/** One card per project per reason: a misconfigured chat must not write a card per message. */
function reportBlocked(
  projectId: string,
  event: ImEvent,
  state: ExternalEventState,
  input: ImDeliveryReporter
): void {
  const reason = state.kind === 'skipped' ? state.reason : state.kind
  const wrote = input.store.appendProjectEventOnce({
    projectId,
    kind: 'decision-pending',
    dedupeKey: `im-blocked:${projectId}:${reason}`,
    payload: JSON.stringify({
      detail: `IM 消息「${event.text.slice(0, 80)}」到了，但没有派发（原因：${reason}）。`
    }),
    at: input.now()
  })
  if (wrote) {
    emitStewardChanged('decision', projectId)
  }
}

type ImDeliveryReporter = Pick<ImDeliverInput, 'store' | 'now'>

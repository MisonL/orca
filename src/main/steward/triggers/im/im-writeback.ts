/**
 * The two write-back entries M4 §5.3 allows (7H): a person answered a card, or a schedule came due.
 * Nothing in the worker or draft path may call this module — the design keeps outward messages on
 * the two entries a person triggered, and `im-writeback-callers.test.ts` pins that.
 *
 * A write-back never guesses a channel. It uses the `ImReplyTarget` the accepted event durably
 * recorded (`steward_im_replies`), refuses a one-time callback a second time, refuses an expired
 * one, and when no sustainable channel exists it records `skipped: no-writeback-channel` where the
 * brief and the attention list can see it rather than pretending the message went out.
 */
import { emitStewardChanged } from '../../ledger/change-notifier'
import type { LedgerStore } from '../../ledger/store'
import type { ImAdapter, ImChat, ImReplyTarget, ImSource } from './im-types'

/**
 * Resolve the adapter that owns a reply target. A chat target names its connection (source, tenant,
 * appId), so two bots on one platform never send through each other; a callback carries no chat and
 * falls back to the platform-level adapter.
 */
export type ImWritebackAdapters = (chat: ImChat | null, source: ImSource) => ImAdapter | null

export type ImWritebackSkipReason = 'no-writeback-channel' | 'consumed' | 'expired'

export type ImWritebackResult =
  | { outcome: 'sent' }
  | { outcome: 'skipped'; reason: ImWritebackSkipReason }

type ImWritebackContext = {
  store: LedgerStore
  adapters: ImWritebackAdapters
  now: () => number
}

/** Write an answer back to the IM conversation the trigger came from. */
export async function writeBackImTarget(
  context: ImWritebackContext,
  input: { externalId: string; projectId: string; text: string }
): Promise<ImWritebackResult> {
  const reply = context.store.getImReply(input.externalId)
  const target = reply === null ? null : parseTarget(reply.targetJson)
  if (reply === null || target === null || target.kind === 'none') {
    return skip(
      context,
      input.projectId,
      `im-writeback:${input.externalId}`,
      'no-writeback-channel'
    )
  }
  const now = context.now()
  if (reply.expiresAt !== null && reply.expiresAt <= now) {
    // A reusable callback names the conversation it came from (DingTalk's session webhook): after it
    // expires the robot API still reaches that chat, which is the one sustainable channel left.
    if (target.kind === 'callback' && target.chat !== undefined) {
      return await sendThrough(
        context,
        target.chat.source,
        { kind: 'chat', chat: target.chat },
        input.text,
        input.projectId,
        { dedupeKey: `im-writeback:${input.externalId}` }
      )
    }
    return skip(context, input.projectId, `im-writeback:${input.externalId}`, 'expired')
  }
  // A one-time callback is spent before the send: two answers racing must not both reach the URL.
  // A failed send then leaves nothing to retry, which is why the caller is told `sent` only after
  // the promise resolves.
  if (target.kind === 'callback' && !target.reusable) {
    if (!context.store.consumeImReply(input.externalId, now)) {
      return skip(context, input.projectId, `im-writeback:${input.externalId}`, 'consumed')
    }
  }
  return await sendThrough(context, reply.source, target, input.text, input.projectId, {
    dedupeKey: `im-writeback:${input.externalId}`
  })
}

/**
 * The "a person answered a card" entry: the decision row names the trigger, and the trigger's
 * external id is the sidecar key the accepted event wrote.
 */
export async function writeBackDecisionAnswer(
  context: ImWritebackContext,
  input: { decisionId: number; text: string }
): Promise<ImWritebackResult> {
  const decision = context.store.getDecision(input.decisionId)
  if (decision === null) {
    return { outcome: 'skipped', reason: 'no-writeback-channel' }
  }
  return await writeBackImTarget(context, {
    externalId: decision.triggerId,
    projectId: decision.projectId,
    text: input.text
  })
}

/**
 * The "a schedule came due" entry. A schedule may only write to a sustainable chat it was given:
 * a one-time callback or no target at all is `no-writeback-channel`, never a guess at a chat.
 */
export async function writeBackScheduleNotice(
  context: ImWritebackContext,
  input: { projectId: string; externalId: string; text: string; target: ImReplyTarget | null }
): Promise<ImWritebackResult> {
  const dedupeKey = `schedule-writeback:${input.externalId}`
  if (input.target === null || input.target.kind !== 'chat') {
    return skip(context, input.projectId, dedupeKey, 'no-writeback-channel')
  }
  return await sendThrough(
    context,
    input.target.chat.source,
    input.target,
    input.text,
    input.projectId,
    { dedupeKey }
  )
}

async function sendThrough(
  context: ImWritebackContext,
  source: string,
  target: ImReplyTarget,
  text: string,
  projectId: string,
  key: { dedupeKey: string }
): Promise<ImWritebackResult> {
  const chat = target.kind === 'chat' ? target.chat : null
  const adapter = isImSource(source) ? context.adapters(chat, source) : null
  if (adapter === null) {
    return skip(context, projectId, key.dedupeKey, 'no-writeback-channel')
  }
  await adapter.send(target, text)
  return { outcome: 'sent' }
}

function parseTarget(targetJson: string): ImReplyTarget | null {
  try {
    const parsed: unknown = JSON.parse(targetJson)
    if (typeof parsed !== 'object' || parsed === null || !('kind' in parsed)) {
      return null
    }
    const kind = (parsed as { kind: unknown }).kind
    if (kind === 'chat' && 'chat' in parsed) {
      return parsed as ImReplyTarget
    }
    if (kind === 'callback' && 'url' in parsed && 'expiresAt' in parsed && 'reusable' in parsed) {
      return parsed as ImReplyTarget
    }
    if (kind === 'none') {
      return parsed as ImReplyTarget
    }
    return null
  } catch {
    return null
  }
}

function skip(
  context: ImWritebackContext,
  projectId: string,
  dedupeKey: string,
  reason: ImWritebackSkipReason
): ImWritebackResult {
  const wrote = context.store.appendProjectEventOnce({
    projectId,
    kind: 'note',
    dedupeKey,
    payload: JSON.stringify({
      detail: `IM 写回没有发出（原因：${reason}）。这条记录在接班会上可见，不会被当作已发送。`
    }),
    at: context.now()
  })
  if (wrote) {
    emitStewardChanged('project', projectId)
  }
  return { outcome: 'skipped', reason }
}

function isImSource(value: string): value is ImSource {
  return value === 'feishu' || value === 'slack' || value === 'wecom' || value === 'dingtalk'
}

/**
 * The two write-back entries M4 §5.3 allows (7H): a person answered a card, or a schedule came due.
 * Nothing in the worker or draft path may call this module — the design keeps outward messages on
 * the two entries a person triggered, and `im-writeback-callers.test.ts` pins that.
 *
 * A write-back never guesses a channel. It uses the `ImReplyTarget` the accepted event durably
 * recorded (`steward_im_replies`), refuses a one-time callback a second time, refuses an expired
 * one, and when no sustainable channel exists it records `skipped: no-writeback-channel` where the
 * brief and the attention list can see it rather than pretending the message went out. A runtime
 * that knows every send will be skipped (degraded) coalesces those notes per project and window
 * instead of one per answered card, so a long outage stays visible without burying other events.
 */
import { emitStewardChanged } from '../../ledger/change-notifier'
import type { LedgerStore } from '../../ledger/store'
import { isImTriggerId } from '../origin-keys'
import { boundWritebackText, type BoundedWriteback } from './im-writeback-bound'
import type { ImAdapter, ImChat, ImReplyTarget, ImSendReceipt, ImSource } from './im-types'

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

/**
 * A degraded runtime skips every send, so per-target skip notes would write one near-identical
 * copy per answered card for as long as the outage lasts. One note per project per window keeps
 * the outage visible in the brief without burying the project's other events. The retune knob.
 */
export const DEGRADED_SKIP_NOTE_WINDOW_MS = 60 * 60 * 1000

/**
 * A platform-side failure repeats for every answered card while the outage lasts (a revoked token
 * fails every send). Failure notes coalesce per project and this window for the same reason skip
 * notes do: one visible note about the outage, not one per card. The retune knob.
 */
export const IM_FAILURE_NOTE_WINDOW_MS = 60 * 60 * 1000

type ImWritebackContext = {
  store: LedgerStore
  adapters: ImWritebackAdapters
  now: () => number
  /**
   * Set by a runtime that knows every send will be skipped (adapters all missing): skip notes
   * coalesce to one per project per window instead of one per target.
   */
  skipNoteWindowMs?: number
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
  // The target's own platform deadline is the authoritative one; the row's expiry mirrors it but a
  // historical row may not carry it. A reusable callback names the conversation it came from
  // (DingTalk's session webhook): after it expires the robot API still reaches that chat, which is
  // the one sustainable channel left.
  if (target.kind === 'callback' && target.expiresAt <= now) {
    if (target.chat !== undefined) {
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
  if (reply.expiresAt !== null && reply.expiresAt <= now) {
    // A row marked expired without a target-level deadline: nothing usable remains.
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
  if (decision === null || !isImTriggerId(decision.triggerId)) {
    // Not an IM-origin judgement (a schedule, a run ending, a desktop message): there is no IM
    // conversation to mirror to, and a note about it would only pollute the project's event stream.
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
  if (!isImSource(source)) {
    return skip(context, projectId, key.dedupeKey, 'no-writeback-channel')
  }
  const adapter = context.adapters(chat, source)
  if (adapter === null) {
    return skip(context, projectId, key.dedupeKey, 'no-writeback-channel')
  }
  // D-M5-16: an over-long reply is cut here, with a visible marker, not by the platform silently.
  const bounded = boundWritebackText(source, text)
  let platformCut = false
  try {
    platformCut = wasPlatformTruncated(await adapter.send(target, bounded.text))
  } catch (error) {
    // A platform failure must be as visible as a missing channel: console alone reads as delivered.
    recordFailure(context, projectId, source)
    throw error
  }
  // Recorded after the send: the note claims the cut text reached the person, and a rejected reply
  // never did.
  if (bounded.truncated) {
    recordTruncation(context, projectId, source, bounded)
  }
  if (platformCut) {
    recordPlatformCut(context, projectId, source)
  }
  return { outcome: 'sent' }
}

/** An adapter that cannot answer returns nothing, so only an explicit `true` is a platform cut. */
function wasPlatformTruncated(receipt: ImSendReceipt | void): boolean {
  return typeof receipt === 'object' && receipt !== null && receipt.platformTruncated === true
}

/**
 * The platform cut a reply our own bound believed fit — §4.13's second signal, and a fact about what
 * the person received, so it belongs in the ledger and not only in a log that rotates away.
 */
function recordPlatformCut(context: ImWritebackContext, projectId: string, source: ImSource): void {
  console.warn(
    `[steward] IM write-back to ${source} came back reporting a platform-side cut — the outbound bound in IM_WRITEBACK_BOUNDS did not cover what the platform counts`
  )
  const wrote = context.store.appendProjectEventOnce({
    projectId,
    kind: 'note',
    dedupeKey: `im-platform-cut:${projectId}:${source}:${Math.floor(context.now() / IM_TRUNCATION_NOTE_WINDOW_MS)}`,
    payload: JSON.stringify({
      detail: `平台自己截断了这条写回（管家按已公布的出站界量过仍被截，说明量法或数字与平台不符）。这条记录在接班会上可见。`
    }),
    at: context.now()
  })
  if (wrote) {
    emitStewardChanged('project', projectId)
  }
}

function parseTarget(targetJson: string): ImReplyTarget | null {
  try {
    const parsed: unknown = JSON.parse(targetJson)
    if (typeof parsed !== 'object' || parsed === null || !('kind' in parsed)) {
      return null
    }
    const value = parsed as Record<string, unknown>
    if (value.kind === 'chat' && isChat(value.chat)) {
      return { kind: 'chat', chat: value.chat }
    }
    if (
      value.kind === 'callback' &&
      typeof value.url === 'string' &&
      typeof value.expiresAt === 'number' &&
      typeof value.reusable === 'boolean' &&
      (value.chat === undefined || isChat(value.chat))
    ) {
      return value as ImReplyTarget
    }
    if (value.kind === 'none') {
      return { kind: 'none' }
    }
    return null
  } catch {
    return null
  }
}

/**
 * A truncation is a fact about what the person received, so it gets a note of its own — but one per
 * project, source and window, like a failure: an agent writing long replies all day must not bury
 * the project's other events in identical rows.
 */
export const IM_TRUNCATION_NOTE_WINDOW_MS = 60 * 60 * 1000

/**
 * A failed send, recorded once per project, source and window; the caller still sees the
 * rejection. The source stays in the key: two platforms failing in one hour are two facts the
 * briefing must be able to tell apart, and the source panel names them individually.
 */
function recordFailure(context: ImWritebackContext, projectId: string, source: string): void {
  const wrote = context.store.appendProjectEventOnce({
    projectId,
    kind: 'note',
    dedupeKey: `im-writeback-error:${projectId}:${source}:${Math.floor(context.now() / IM_FAILURE_NOTE_WINDOW_MS)}`,
    payload: JSON.stringify({
      detail: 'IM 写回发送失败（平台侧错误）。这条记录在接班会上可见，不会被当作已发送。'
    }),
    at: context.now()
  })
  if (wrote) {
    emitStewardChanged('project', projectId)
  }
}

/** D-M5-16: the note and log line for a reply that went out cut to the platform's own bound. */
function recordTruncation(
  context: ImWritebackContext,
  projectId: string,
  source: ImSource,
  bounded: BoundedWriteback
): void {
  const label = bounded.unit === 'bytes' ? '字节' : '字符'
  console.info(
    `[steward] IM write-back to ${source} was truncated: ${bounded.original} ${bounded.unit} over the ${bounded.limit} ${bounded.unit} bound`
  )
  const wrote = context.store.appendProjectEventOnce({
    projectId,
    kind: 'note',
    dedupeKey: `im-writeback-truncated:${projectId}:${source}:${Math.floor(context.now() / IM_TRUNCATION_NOTE_WINDOW_MS)}`,
    payload: JSON.stringify({
      detail: `IM 写回内容超过平台上限（原文 ${bounded.original} ${label}，上限 ${bounded.limit} ${label}），已截断后发出；这条记录在接班会上可见。`
    }),
    at: context.now()
  })
  if (wrote) {
    emitStewardChanged('project', projectId)
  }
}

function isChat(value: unknown): value is ImChat {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const chat = value as Record<string, unknown>
  return (
    typeof chat.tenant === 'string' &&
    typeof chat.appId === 'string' &&
    isImSource(String(chat.source)) &&
    typeof chat.chatId === 'string' &&
    (chat.threadId === undefined || typeof chat.threadId === 'string')
  )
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
    dedupeKey:
      context.skipNoteWindowMs === undefined
        ? dedupeKey
        : `im-writeback-window:${projectId}:${Math.floor(context.now() / context.skipNoteWindowMs)}`,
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

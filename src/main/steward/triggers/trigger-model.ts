/**
 * What an external event must be able to say about itself before it may start work (M4 §5.1):
 * its own identity for dedupe, the object it belongs to, a one-sentence summary for cards, and a
 * pointer to the raw payload that never leaves the main process.
 *
 * Nothing here dispatches. The adapters' job is to produce these; the trigger engine's is to record
 * one, apply the admission gate, and hand the verdict's own `external` trigger to the router.
 */
import type { GithubOrigin } from './origin-keys'

/** The six capabilities the gate checks before an external event may dispatch (C-M4-21, §13). */
export type AdmissionPrerequisite =
  /** ① 停滞终止：a stuck run can be stopped (Task 4). */
  | 'watchdog'
  /** ② 跨版本 verify 的过渡模式与写屏障 (Tasks 2 & 5). */
  | 'verify-bridge'
  /** ③ 租约 fencing：only the lease holder dispatches (Task 3). */
  | 'lease-fencing'
  /** ④ 只读/控制面 DTO 与 scope (Task 3). */
  | 'remote-scope'
  /** ⑤ per-task worktree 隔离 (Task 6). */
  | 'per-task-worktree'
  /** ⑥ 升级连续性验收 (Task 10). */
  | 'update-continuity'

export const ADMISSION_PREREQUISITES: readonly AdmissionPrerequisite[] = [
  'watchdog',
  'verify-bridge',
  'lease-fencing',
  'remote-scope',
  'per-task-worktree',
  'update-continuity'
]

/**
 * What an event was allowed to do, recorded with it so "why did nothing happen last night" is a
 * lookup rather than a reconstruction (C-M4-1: every skipped trigger is still written to the table).
 */
export type ExternalEventState =
  | { kind: 'accepted' }
  /** The event is durably recorded but the router has not accepted the handoff yet. */
  | { kind: 'delivery-pending' }
  | { kind: 'merged'; into: string }
  | { kind: 'skipped'; reason: SkipReason }

/**
 * The prerequisites this build has in place, as one value the caller records and the gate consults
 * (C-M4-21). `known: false` is "nobody recorded them", and the gate refuses on it: an absence of
 * evidence is not evidence that every guarantee is behind the event.
 */
export type AvailablePrerequisites =
  | { known: true; available: ReadonlySet<AdmissionPrerequisite> }
  | { known: false }

export type SkipReason =
  /** The event names a project the ledger does not hold, or one never opened for this source. */
  | 'project-unknown'
  /** The account that sent it is not on the project's allow-list. */
  | 'not-authorized'
  /** The same chat sent more than its share this minute. */
  | 'rate-limited'
  /** A prerequisite capability is missing, so nothing may dispatch yet (C-M4-21). */
  | 'prerequisite-missing'
  /** The queue is at its cap; the event is recorded and not run. */
  | 'queue-full'
  /** Waited past the 24h queue horizon. */
  | 'expired'
  /** The platform payload lacked a tenant, app, chat or principal segment; it was never keyed. */
  | 'identity-missing'
  /** No sustainable write-back channel exists (for example WeCom before the user has messaged). */
  | 'no-writeback-channel'
  /** The platform delivered a content type this version does not consume (image/voice/file/video). */
  | 'unsupported-content'
  /** Q-M5-7: the text crossed `IM_MESSAGE_MAX_UTF8_BYTES`; refused whole, never truncated. */
  | 'message-too-long'

/**
 * The gate (C-M4-21): every prerequisite the build has, and which of them are not in place right
 * now. The caller decides what "missing" means for it — the engine records the event with
 * `skipped: prerequisite-missing` and does not dispatch.
 */
export function missingPrerequisites(
  available: ReadonlySet<AdmissionPrerequisite>
): AdmissionPrerequisite[] {
  return ADMISSION_PREREQUISITES.filter((prerequisite) => !available.has(prerequisite))
}

/** One GitHub event as an adapter reads it, before it becomes a trigger. */
export type GithubEventInput = {
  origin: GithubOrigin
  /** What makes this delivery distinct within its object: `updated_at`, a comment id, an attempt. */
  distinct: string
  title: string
  body: string
}

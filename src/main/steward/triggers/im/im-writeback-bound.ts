/**
 * Outbound write-back length bounds, one per platform (M5 §4.13, D-M5-16). Q-M5-7 bounded what a
 * person's message may bring *in*; this bounds what the steward writes *out*: past the platform's
 * own figure a reply is cut off or rejected by the platform, silently — the one thing §4.10 does
 * not allow — so the text is cut here, at a character boundary, with an explicit marker that names
 * both sizes.
 *
 * Each bound is the platform's own published outbound figure for the payload this build sends:
 * - wecom: `aibot_send_msg` markdown `content`, 20,480 bytes (developer.work.weixin.qq.com path/101463).
 * - dingtalk: robot group-message `msgParam`, 15,000 bytes (open.dingtalk.com the-robot-sends-a-group-message);
 *   the custom-robot webhook publishes no figure, so the same bound covers it.
 * - feishu: text message request body, 150 KB (open.feishu.cn im-v1/message/create, error 230025).
 * - slack: `chat.postMessage` text, 40,000 characters (api.slack.com/methods/chat.postMessage).
 *
 * What is counted is what the platform counts: wecom says bytes of the markdown content, dingtalk
 * bytes of the `msgParam` JSON string, feishu bytes of the `content` JSON string, slack characters.
 */
import { sliceAtCodeUnitLimit } from '../../../../shared/surrogate-safe-text-slice'
import type { ImSource } from './im-types'

export type ImWritebackUnit = 'bytes' | 'characters'

export type ImWritebackBound = { limit: number; unit: ImWritebackUnit }

/** The published outbound figure per platform, with the direction it was read from (§4.13). */
export const IM_WRITEBACK_BOUNDS: Record<ImSource, ImWritebackBound> = {
  wecom: { limit: 20_480, unit: 'bytes' },
  dingtalk: { limit: 15_000, unit: 'bytes' },
  feishu: { limit: 150 * 1024, unit: 'bytes' },
  slack: { limit: 40_000, unit: 'characters' }
}

/** The size the platform will count for `content` after the gateway wraps it for that platform. */
const SIZE_OF: Record<ImSource, (content: string) => number> = {
  wecom: (content) => Buffer.byteLength(content, 'utf8'),
  dingtalk: (content) => Buffer.byteLength(JSON.stringify({ content }), 'utf8'),
  feishu: (content) => Buffer.byteLength(JSON.stringify({ text: content }), 'utf8'),
  slack: (content) => [...content].length
}

export type BoundedWriteback = {
  /** What may be handed to the adapter: the original text, or the cut text with its marker. */
  text: string
  truncated: boolean
  /** The size of the original text, in the platform's own unit. */
  original: number
  limit: number
  unit: ImWritebackUnit
}

function unitLabel(unit: ImWritebackUnit): string {
  return unit === 'bytes' ? '字节' : '字符'
}

/** The sentence a cut reply carries, so the reader knows what happened and where the rest is. */
function truncationMark(original: number, limit: number, unit: ImWritebackUnit): string {
  const label = unitLabel(unit)
  return `\n\n…（已截断：原文 ${original} ${label}，本平台上限 ${limit} ${label}；完整内容见 Orca 的管家视图）`
}

/**
 * Bound a write-back text for its platform. A text that fits comes back untouched. Over the bound
 * it is cut at the longest prefix (never inside a surrogate pair) whose marked form still fits, so
 * the marker always survives whole: the person reads a sentence, not a figure the platform cut.
 */
export function boundWritebackText(source: ImSource, text: string): BoundedWriteback {
  const { limit, unit } = IM_WRITEBACK_BOUNDS[source]
  const sizeOf = SIZE_OF[source]
  const original = sizeOf(text)
  if (original <= limit) {
    return { text, truncated: false, original, limit, unit }
  }
  const mark = truncationMark(original, limit, unit)
  // Every bound here is at least 15,000, so the marker fits with room to spare; a hypothetical
  // bound smaller than the marker would still rather send a cut text bare than a message over it.
  const marked = sizeOf(mark) < limit
  const fits = (units: number): boolean =>
    sizeOf(marked ? sliceAtCodeUnitLimit(text, units) + mark : sliceAtCodeUnitLimit(text, units)) <=
    limit
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(mid)) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  const head = sliceAtCodeUnitLimit(text, low)
  return {
    text: marked ? head + mark : head,
    truncated: true,
    original,
    limit,
    unit
  }
}

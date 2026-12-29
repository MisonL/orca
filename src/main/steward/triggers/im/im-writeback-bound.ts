/**
 * Outbound write-back length bounds, one per platform (M5 §4.13, D-M5-16). Q-M5-7 bounded what a
 * person's message may bring *in*; this bounds what the steward writes *out*: past the platform's
 * own figure a reply is cut off or rejected by the platform, silently — the one thing §4.10 does
 * not allow — so the text is cut here, at a character boundary, with an explicit marker that names
 * both sizes.
 *
 * Each bound is the platform's own published outbound figure for the payload this build sends:
 * - wecom: `aibot_send_msg` markdown `content`, 20,480 bytes (developer.work.weixin.qq.com path/101463 and
 *   path/101138, both worded verbatim 「消息内容，最长不超过20480个字节，必须是utf8编码。」 — the full parameter
 *   row was read from both pages on 12-28); that is the string the gateway sends verbatim
 *   (`wecom-sdk-gateway.ts`), so it is counted as is.
 * - dingtalk: robot group-message `msgParam`, 15,000 bytes (open.dingtalk.com the-robot-sends-a-group-message);
 *   the custom-robot page (open.dingtalk.com/document/development/custom-robots-send-group-messages) publishes
 *   a rate limit — 20 messages a minute — and no length at all, which was checked against that page's whole
 *   body including its `text.content` parameter row (12-28). The webhook path sends a slightly larger
 *   wrapper, so the larger wrapper is measured against the same number; the webhook path stays inside it
 *   only if its own unpublished limit is at least 15,000 — assumed, not published.
 * - feishu: the create page's Note names the counted thing outright — `The maximum size of a text message
 *   request body cannot exceed 150 KB.` and `JSON strings need to be escaped. For example, the line break
 *   \n is escaped as \\n.` (open.feishu.cn im/v1/message/create, read 12-29); error 230025 「消息体长度超出
 *   限制。文本消息最大不能超过 150 KB」 agrees, and its warning that heavy style tags make 消息体 larger than
 *   the request body does not apply to the plain text this build sends. 150 KB is read as the smaller
 *   decimal 150,000 bytes. What is measured is the whole body the gateway posts
 *   (`{receive_id, msg_type:'text', content}` with `content` as an escaped JSON string), not the
 *   inner `{text}`: every quote and newline in the text is escaped once more inside `content`.
 * - slack: `chat.postMessage` says "limit the `text` field to 4,000 characters" (longer text may be split
 *   into multiple messages of up to about 4,000 characters each) and "Slack will truncate messages
 *   containing more than 40,000 characters", with a `message_truncated` warning in the response that
 *   `slack-sdk-gateway.ts` reads as a second signal (§4.13; the bound should make it unreachable)
 *   (docs.slack.dev/reference/methods/chat.postMessage). The page names the number without saying how a
 *   character is counted, so text is measured in UTF-16 code units — never fewer than code points or
 *   graphemes, so the bound holds under any character-style reading (a 40,000-emoji reply is 40,000 code
 *   points but 80,000 units). A UTF-8 byte reading is not covered (CJK is 3 bytes per unit) — the page
 *   does not suggest one.
 *
 * What is counted is what the platform counts, or the larger thing when the platform's page is
 * silent about the wrapper or the counting rule: wecom bytes of the markdown content, dingtalk bytes
 * of the larger send wrapper, feishu bytes of the request body, slack UTF-16 code units.
 */
import { sliceAtCodeUnitLimit } from '../../../../shared/surrogate-safe-text-slice'
import type { ImSource } from './im-types'

export type ImWritebackUnit = 'bytes' | 'characters'

export type ImWritebackBound = { limit: number; unit: ImWritebackUnit }

/** The published outbound figure per platform, with the direction it was read from (§4.13). */
export const IM_WRITEBACK_BOUNDS: Record<ImSource, ImWritebackBound> = {
  wecom: { limit: 20_480, unit: 'bytes' },
  dingtalk: { limit: 15_000, unit: 'bytes' },
  feishu: { limit: 150_000, unit: 'bytes' },
  slack: { limit: 40_000, unit: 'characters' }
}

/** A feishu chat id (`oc_` plus 32 hex) is not known where the text is bounded, so the measure
 *  reserves this many bytes of the body for it; the `receive_id` key and its quotes are counted. */
const FEISHU_RECEIVE_ID_ALLOWANCE = 64

/** The size the platform will count for `content` after the gateway wraps it for that platform —
 *  or, where the platform's page leaves the counting rule unstated, the largest of the character-style
 *  readings (units are never below code points or graphemes; a UTF-8 byte reading is not covered). */
const SIZE_OF: Record<ImSource, (content: string) => number> = {
  wecom: (content) => Buffer.byteLength(content, 'utf8'),
  // The webhook wrapper is larger than the robot `msgParam` (`{content}`) for the same text, so
  // measuring it keeps both send paths inside the one published figure, assuming the webhook's
  // unpublished limit is no smaller.
  dingtalk: (content) =>
    Buffer.byteLength(JSON.stringify({ msgtype: 'text', text: { content } }), 'utf8'),
  feishu: (content) =>
    Buffer.byteLength(
      JSON.stringify({
        receive_id: '',
        msg_type: 'text',
        content: JSON.stringify({ text: content })
      }),
      'utf8'
    ) + FEISHU_RECEIVE_ID_ALLOWANCE,
  // UTF-16 code units: never fewer than code points or graphemes, so the 40,000 figure holds
  // whether Slack counts characters, code points or units; a byte reading is not covered.
  slack: (content) => content.length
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
  const marked = sizeOf(mark) <= limit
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

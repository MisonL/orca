import { describe, expect, it } from 'vitest'
import { boundWritebackText } from './im-writeback-bound'

/**
 * D-M5-16 (M5 §4.13): what the steward writes back is bounded by the platform's own published
 * outbound figure, cut at a character boundary, and the cut is announced in the message itself.
 * Assertions are behavioral: sizes are measured on the payload each gateway actually sends, and
 * the announcement is checked by what it carries (a shorter text, the two sizes) not by wording.
 */

/** The request body feishu-sdk-gateway posts, with a realistic chat id standing in for the real one. */
function feishuBody(text: string): string {
  return JSON.stringify({
    receive_id: `oc_${'a'.repeat(32)}`,
    msg_type: 'text',
    content: JSON.stringify({ text })
  })
}

/** The body dingtalk-sdk-gateway posts on the webhook path; the robot `msgParam` is smaller. */
function dingtalkBody(text: string): string {
  return JSON.stringify({ msgtype: 'text', text: { content: text } })
}

describe('boundWritebackText leaves what fits alone', () => {
  it('returns the text untouched, with truncated false, at exactly the bound', () => {
    const text = 'a'.repeat(20_480)
    const bounded = boundWritebackText('wecom', text)
    expect(bounded.truncated).toBe(false)
    expect(bounded.text).toBe(text)
    expect(bounded.original).toBe(20_480)
  })

  it('counts CJK as bytes for wecom, so a Chinese reply is measured the way the platform measures it', () => {
    // 6,827 CJK characters are 20,481 bytes: one byte over, though 6,827 is nowhere near 20,480.
    const text = '汉'.repeat(6827)
    expect(Buffer.byteLength(text, 'utf8')).toBe(20_481)
    expect(boundWritebackText('wecom', text).truncated).toBe(true)
    expect(boundWritebackText('wecom', '汉'.repeat(6826)).truncated).toBe(false)
  })

  it('counts slack in UTF-16 code units, so the measure is never below the characters Slack names', () => {
    // The page says 40,000 characters without a counting rule; code units are never fewer than
    // code points or graphemes. 20,000 astral emoji are 40,000 units (20,000 characters, 80,000
    // bytes); one more emoji is over.
    // Mutation: count code points → the 20,001-emoji reply fits, so `expect(over.truncated).toBe(true)` goes red.
    // Mutation: count bytes → the 20,000-emoji reply is cut, so `expect(fitted.truncated).toBe(false)` goes red.
    const fits = '🙂'.repeat(20_000)
    expect(fits.length).toBe(40_000)
    expect([...fits].length).toBe(20_000)
    const fitted = boundWritebackText('slack', fits)
    expect(fitted.truncated).toBe(false)
    const over = boundWritebackText('slack', `${fits}🙂`)
    expect(over.truncated).toBe(true)
    expect(over.text.length).toBeLessThanOrEqual(40_000)
  })
})

describe('boundWritebackText cuts an over-long reply visibly', () => {
  it('keeps the wecom reply inside 20,480 bytes and names both sizes', () => {
    const text = 'x'.repeat(30_000)
    const bounded = boundWritebackText('wecom', text)
    expect(bounded.truncated).toBe(true)
    expect(Buffer.byteLength(bounded.text, 'utf8')).toBeLessThanOrEqual(20_480)
    expect(bounded.text.startsWith(text.slice(0, 20_000))).toBe(true)
    // The cut says what happened: the size it was and the bound it hit.
    expect(bounded.text).toContain(String(text.length))
    expect(bounded.text).toContain(String(20_480))
    // Mutation: exclude the marker from the measure → the head fills all 20,480 bytes and the
    // sentence has nowhere to go, so the sent text is over the bound.
    expect(bounded.text.length).toBeGreaterThan(20_000)
  })

  it('measures dingtalk the way its senders wrap the text, so escapes count', () => {
    // 14,001 raw bytes fit 15,000; the JSON escaping pushes the webhook body over it.
    // Mutation: count the raw text → this reply goes out past the bound the platform enforces.
    const text = `${'a\n'.repeat(7000)}b`
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(15_000)
    expect(Buffer.byteLength(dingtalkBody(text), 'utf8')).toBeGreaterThan(15_000)
    const bounded = boundWritebackText('dingtalk', text)
    expect(bounded.truncated).toBe(true)
    expect(Buffer.byteLength(dingtalkBody(bounded.text), 'utf8')).toBeLessThanOrEqual(15_000)
    expect(
      Buffer.byteLength(JSON.stringify({ content: bounded.text }), 'utf8')
    ).toBeLessThanOrEqual(15_000)
  })

  it('measures feishu on the request body, where the content string is escaped a second time', () => {
    // 149,981 bytes of content JSON fit 150,000 on their own; in the posted body every newline's
    // backslash is escaped again, which pushes it over. Mutation: measure only `{text}` → not cut.
    const text = 'a\n'.repeat(49_990)
    expect(Buffer.byteLength(JSON.stringify({ text }), 'utf8')).toBe(149_981)
    expect(Buffer.byteLength(feishuBody(text), 'utf8')).toBeGreaterThan(150_000)
    const bounded = boundWritebackText('feishu', text)
    expect(bounded.truncated).toBe(true)
    expect(Buffer.byteLength(feishuBody(bounded.text), 'utf8')).toBeLessThanOrEqual(150_000)
  })

  it('never cuts in the middle of a surrogate pair', () => {
    // 6,000 CJK (18,000 bytes) then astral emoji: the 20,480-byte cut lands inside the emoji run. The
    // one-byte prefixes (pad 1 and 5) put it exactly between a high and a low surrogate, which is
    // where a plain code-unit cut would send a broken character — measured, not assumed.
    const cuts = [0, 1, 2, 3, 4, 5].map((pad) => {
      const text = `${'a'.repeat(pad)}${'漢'.repeat(6000)}${'🙂'.repeat(2000)}`
      const bounded = boundWritebackText('wecom', text)
      // Where the announced tail starts; asserted below so a reworded marker cannot turn the
      // surrogate check vacuous (indexOf → -1 would slice off only the last character).
      const markerAt = bounded.text.indexOf('\n\n…')
      const head = bounded.text.slice(0, markerAt)
      return {
        pad,
        truncated: bounded.truncated,
        markerAt,
        lone: /[\uD800-\uDBFF]$/.test(head),
        bytes: Buffer.byteLength(bounded.text, 'utf8')
      }
    })
    expect(cuts.every((cut) => cut.truncated)).toBe(true)
    expect(cuts.filter((cut) => cut.markerAt <= 0).map((cut) => cut.pad)).toEqual([])
    expect(cuts.filter((cut) => cut.lone).map((cut) => cut.pad)).toEqual([])
    expect(cuts.filter((cut) => cut.bytes > 20_480).map((cut) => cut.pad)).toEqual([])
  })

  it('reports the original size it was measured against, per unit', () => {
    const slack = boundWritebackText('slack', 'a'.repeat(40_001))
    expect(slack).toMatchObject({
      truncated: true,
      original: 40_001,
      limit: 40_000,
      unit: 'characters'
    })
    const feishu = boundWritebackText('feishu', 'a'.repeat(160_000))
    expect(feishu.unit).toBe('bytes')
    expect(feishu.truncated).toBe(true)
    expect(feishu.limit).toBe(150_000)
    expect(Buffer.byteLength(feishuBody(feishu.text), 'utf8')).toBeLessThanOrEqual(150_000)
  })
})

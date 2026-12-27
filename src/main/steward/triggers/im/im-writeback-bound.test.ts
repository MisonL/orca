import { describe, expect, it } from 'vitest'
import {
  boundWritebackText,
  IM_WRITEBACK_BOUNDS,
  type ImWritebackBound
} from './im-writeback-bound'
import type { ImSource } from './im-types'

/**
 * D-M5-16 (M5 §4.13): what the steward writes back is bounded by the platform's own published
 * outbound figure, cut at a character boundary, and the cut is announced in the message itself.
 */

const BOUND_OF: Record<ImSource, ImWritebackBound> = IM_WRITEBACK_BOUNDS

describe('the write-back bounds are the published figures', () => {
  it('carries one bound per platform, in the unit that platform counts', () => {
    expect(BOUND_OF.wecom).toEqual({ limit: 20_480, unit: 'bytes' })
    expect(BOUND_OF.dingtalk).toEqual({ limit: 15_000, unit: 'bytes' })
    expect(BOUND_OF.feishu).toEqual({ limit: 150 * 1024, unit: 'bytes' })
    expect(BOUND_OF.slack).toEqual({ limit: 40_000, unit: 'characters' })
  })
})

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
})

describe('boundWritebackText cuts an over-long reply visibly', () => {
  it('keeps the wecom reply inside 20,480 bytes and names both sizes', () => {
    const text = 'x'.repeat(30_000)
    const bounded = boundWritebackText('wecom', text)
    expect(bounded.truncated).toBe(true)
    expect(Buffer.byteLength(bounded.text, 'utf8')).toBeLessThanOrEqual(20_480)
    expect(bounded.text).toContain('已截断')
    expect(bounded.text).toContain('30000 字节')
    expect(bounded.text).toContain('20480 字节')
    expect(bounded.text).toContain('管家视图')
    // Mutation: measure the cut text without the marker → the marker is what makes the cut visible.
    expect(bounded.text.endsWith('管家视图）')).toBe(true)
  })

  it('measures dingtalk the way the robot API does, on the msgParam JSON string', () => {
    // 14,001 raw bytes fit the 15,000-byte bound; the escaped newlines push the msgParam JSON over
    // it. Mutation: count the raw text → this reply goes out past the bound the platform enforces.
    const text = `${'a\n'.repeat(7000)}b`
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(15_000)
    expect(Buffer.byteLength(JSON.stringify({ content: text }), 'utf8')).toBeGreaterThan(15_000)
    const bounded = boundWritebackText('dingtalk', text)
    expect(bounded.truncated).toBe(true)
    expect(
      Buffer.byteLength(JSON.stringify({ content: bounded.text }), 'utf8')
    ).toBeLessThanOrEqual(15_000)
  })

  it('counts slack characters, not bytes, so an emoji is one unit to the platform', () => {
    // 40,000 astral emoji are 160,000 bytes and 80,000 UTF-16 units, but 40,000 characters: slack's
    // own count. Mutation: measure bytes or code units → the first assertion goes red.
    const fits = '🙂'.repeat(40_000)
    expect(Buffer.byteLength(fits, 'utf8')).toBeGreaterThan(40_000)
    expect(fits.length).toBeGreaterThan(40_000)
    expect(boundWritebackText('slack', fits).truncated).toBe(false)
    const over = boundWritebackText('slack', `${fits}🙂`)
    expect(over.truncated).toBe(true)
    expect([...over.text].length).toBeLessThanOrEqual(40_000)
  })

  it('never cuts in the middle of a surrogate pair', () => {
    // 6,000 CJK (18,000 bytes) then astral emoji: the 20,480-byte cut lands inside the emoji run. The
    // one-byte prefixes (pad 1 and 5) put it exactly between a high and a low surrogate, which is
    // where a plain code-unit cut would send a broken character — measured, not assumed.
    const cuts = [0, 1, 2, 3, 4, 5].map((pad) => {
      const text = `${'a'.repeat(pad)}${'漢'.repeat(6000)}${'🙂'.repeat(2000)}`
      const bounded = boundWritebackText('wecom', text)
      const head = bounded.text.slice(0, bounded.text.indexOf('\n\n…'))
      return {
        pad,
        truncated: bounded.truncated,
        lone: /[\uD800-\uDBFF]$/.test(head),
        bytes: Buffer.byteLength(bounded.text, 'utf8')
      }
    })
    expect(cuts.every((cut) => cut.truncated)).toBe(true)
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
    const feishu = boundWritebackText('feishu', 'a'.repeat(150 * 1024))
    expect(feishu.unit).toBe('bytes')
    expect(feishu.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify({ text: feishu.text }), 'utf8')).toBeLessThanOrEqual(
      150 * 1024
    )
  })
})

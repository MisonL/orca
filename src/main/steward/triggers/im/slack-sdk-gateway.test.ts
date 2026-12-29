import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  postTextWatchingTruncation,
  toSlackInbound,
  warnIfPlatformTruncated
} from './slack-sdk-gateway'

describe('toSlackInbound', () => {
  it('reads an app_mention payload', () => {
    const inbound = toSlackInbound(
      {
        type: 'app_mention',
        user: 'U1',
        text: '<@B1> hi',
        ts: '1700000000.000100',
        channel: 'C1',
        channel_type: 'channel',
        thread_ts: '1700000000.000001'
      },
      { team_id: 'T1' }
    )
    expect(inbound).toEqual({
      teamId: 'T1',
      userId: 'U1',
      channelId: 'C1',
      channelType: 'channel',
      ts: '1700000000.000100',
      threadTs: '1700000000.000001',
      text: '<@B1> hi'
    })
  })

  it('carries bot and subtype markers so the adapter can ignore them', () => {
    const inbound = toSlackInbound(
      {
        type: 'message',
        subtype: 'message_changed',
        bot_id: 'B1',
        user: 'U1',
        text: 'changed',
        ts: '1700000000.000100',
        channel: 'C1',
        channel_type: 'im'
      },
      { team_id: 'T1' }
    )
    expect(inbound).toMatchObject({ botId: 'B1', subtype: 'message_changed', channelType: 'im' })
    expect(inbound.threadTs).toBeUndefined()
  })

  it('keeps missing fields empty instead of inventing values', () => {
    const inbound = toSlackInbound({ type: 'message' }, {})
    expect(inbound).toMatchObject({ teamId: '', userId: '', channelId: '', ts: '', text: '' })
  })
})

describe('warnIfPlatformTruncated', () => {
  it('logs any Slack warning, but only message_truncated counts as a platform cut', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(warnIfPlatformTruncated('C1', { ok: true, ts: '1.2' })).toBe(false)
    expect(warnIfPlatformTruncated('C1', undefined)).toBe(false)
    expect(warnIfPlatformTruncated('C1', null)).toBe(false)
    expect(warnIfPlatformTruncated('C1', { warning: '' })).toBe(false)
    expect(warnIfPlatformTruncated('C1', { warning: 42 })).toBe(false)
    expect(warn).not.toHaveBeenCalled()
    // Mutation: never read the response → a platform cut stays silent, text the steward believed
    // it had bounded is lost without the marker, and nothing says so.
    expect(warnIfPlatformTruncated('C1', { ok: true, warning: 'message_truncated' })).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    const line = String(warn.mock.calls[0]?.[0])
    expect(line).toContain('message_truncated')
    expect(line).toContain('C1')
    expect(line).toContain('cut')
    warn.mockClear()
    // Any other warning is logged under its own name, and is not a cut: this boolean is what the
    // write-back layer turns into a ledger note, so a charset warning must not file a truncation.
    // Mutation: return true for any non-empty warning → the platform never cut anything and the
    // handover gets a note claiming it did.
    expect(warnIfPlatformTruncated('C1', { ok: true, warning: 'superfluous_charset' })).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    const other = String(warn.mock.calls[0]?.[0])
    expect(other).toContain('superfluous_charset')
    expect(other).not.toContain('cut')
    warn.mockRestore()
  })
})

describe('postTextWatchingTruncation', () => {
  it('reads the warning on the send path and posts the text the caller gave it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const posted: { channel: string; text: string }[] = []
    const fired = await postTextWatchingTruncation(
      async (args) => {
        posted.push(args)
        return { ok: true, warning: 'message_truncated' }
      },
      'C1',
      'hi'
    )
    expect(posted).toEqual([{ channel: 'C1', text: 'hi' }])
    expect(fired).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    // Mutation: drop the warnIfPlatformTruncated call inside the helper (check the response and
    // forget it) → fired turns false and the warning never reaches the log.
    const clean = await postTextWatchingTruncation(async () => ({ ok: true }), 'C2', 'x')
    expect(clean).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

describe('loader contract', () => {
  it('loads the Slack SDKs through createRequire, never a dynamic import', () => {
    // The orcad server ships these SDKs as staged minified CJS without a package.json; an ESM
    // import of that artifact exposes only `default` and SocketModeClient is undefined at runtime.
    // Mutation: switch back to a dynamic import (even via a variable) → every unit test stays
    // green and the packaged orcad dies on the first Slack write-back. This file has no legitimate
    // dynamic import, so any `import(` shape fails the guard.
    const source = readFileSync(join(import.meta.dirname, 'slack-sdk-gateway.ts'), 'utf8')
    expect(source).toContain('createRequire')
    expect(source).not.toMatch(/\bimport\s*\(/)
  })
})

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { toSlackInbound } from './slack-sdk-gateway'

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

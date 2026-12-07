import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { makeStore, NOW } from '../../router/runner.test-support'
import type { StewardImSettings } from '../../../../shared/steward-settings-types'
import type { ImAdapter, ImIngressHandlers, ImReplyTarget } from './im-types'
import { createDegradedImRuntime, startImRuntime } from './im-runtime'

const SETTINGS: StewardImSettings = {
  enabled: true,
  connections: [
    {
      id: 'conn-1',
      source: 'feishu',
      transport: 'feishu-long-connection',
      tenant: 'tenant-a',
      appId: 'app-1',
      credentialRef: 'feishu-main',
      projects: [
        {
          projectId: 'p1',
          chats: ['chat-1'],
          allowFrom: [{ kind: 'feishu-open-id', value: 'ou-1' }]
        }
      ]
    }
  ]
}

const CHAT: ImReplyTarget = {
  kind: 'chat',
  chat: { tenant: 'tenant-a', appId: 'app-1', source: 'feishu', chatId: 'chat-1' }
}

function credentialsFile(entries: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'steward-im-runtime-'))
  const path = join(dir, 'im-credentials.json')
  writeFileSync(path, JSON.stringify({ version: 1, entries }), { mode: 0o600 })
  return path
}

const CREDENTIALS = credentialsFile({
  'feishu-main': { source: 'feishu', appSecret: 'secret' }
})

function fakeAdapter(send: (target: ImReplyTarget, text: string) => Promise<void>): {
  adapter: ImAdapter
  started: ReturnType<typeof vi.fn>
  stopped: ReturnType<typeof vi.fn>
} {
  const stopped = vi.fn(async () => {})
  const started = vi.fn(async (_handlers: ImIngressHandlers) => ({ stop: stopped }))
  return { adapter: { canReceive: true, start: started, send }, started, stopped }
}

const handlers = {
  onEvent: async () => 'accepted' as const,
  onRejected: async () => 'blocked' as const
}

describe('startImRuntime', () => {
  it('opens nothing while the master switch is off', async () => {
    const buildAdapter = vi.fn()
    const runtime = await startImRuntime({
      settings: () => ({ enabled: false, connections: SETTINGS.connections }),
      credentialsPath: CREDENTIALS,
      store: makeStore(),
      ...handlers,
      buildAdapter
    })
    expect(buildAdapter).not.toHaveBeenCalled()
    await runtime.stop()
  })

  it('starts one receiving adapter and writes a decision answer back through it', async () => {
    const store = makeStore()
    store.saveImReply({
      externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1',
      projectId: 'p1',
      source: 'feishu',
      targetJson: JSON.stringify(CHAT),
      createdAt: NOW,
      expiresAt: null
    })
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-1',
      inputJson: '{}'
    })
    const send = vi.fn(async () => {})
    const fake = fakeAdapter(send)
    const runtime = await startImRuntime({
      settings: () => SETTINGS,
      credentialsPath: CREDENTIALS,
      store,
      ...handlers,
      now: () => NOW,
      buildAdapter: async () => fake.adapter
    })
    expect(fake.started).toHaveBeenCalledTimes(1)
    await runtime.writeBackAnswer({
      decisionId: claim.id,
      action: 'approve-dispatch-once'
    })
    // The receipt leaves Orca for an external chat, where no UI language applies: both lines must go out.
    expect(send).toHaveBeenCalledWith(
      CHAT,
      '管家：已批准派发一次。\nSteward: one dispatch approved.'
    )
    await runtime.stop()
    expect(fake.stopped).toHaveBeenCalledTimes(1)
  })

  it('sends a due schedule notice to the project’s first bound chat', async () => {
    const send = vi.fn(async () => {})
    const fake = fakeAdapter(send)
    const runtime = await startImRuntime({
      settings: () => SETTINGS,
      credentialsPath: CREDENTIALS,
      store: makeStore(),
      ...handlers,
      now: () => NOW,
      buildAdapter: async () => fake.adapter
    })
    await runtime.notifyScheduleFired({
      projectId: 'p1',
      externalId: 'sched:s1:1',
      text: '早报',
      at: NOW
    })
    expect(send).toHaveBeenCalledWith(CHAT, '早报')
    await runtime.stop()
  })

  it('reads the schedule’s chat binding from the current settings, not the startup snapshot', async () => {
    let live: StewardImSettings = SETTINGS
    const send = vi.fn(async () => {})
    const fake = fakeAdapter(send)
    const runtime = await startImRuntime({
      settings: () => live,
      credentialsPath: CREDENTIALS,
      store: makeStore(),
      ...handlers,
      now: () => NOW,
      buildAdapter: async () => fake.adapter
    })
    const first = SETTINGS.connections?.[0]
    if (first === undefined) {
      throw new Error('the fixture has no connection')
    }
    live = {
      enabled: true,
      connections: [
        {
          ...first,
          projects: [{ ...first.projects[0], chats: ['chat-2'] }]
        }
      ]
    }
    await runtime.notifyScheduleFired({
      projectId: 'p1',
      externalId: 'sched:s1:2',
      text: '早报',
      at: NOW
    })
    expect(send).toHaveBeenCalledWith(
      {
        kind: 'chat',
        chat: { tenant: 'tenant-a', appId: 'app-1', source: 'feishu', chatId: 'chat-2' }
      },
      '早报'
    )
    await runtime.stop()
  })

  it('records no-writeback-channel when a schedule’s project has no bound chat', async () => {
    const store = makeStore()
    const fake = fakeAdapter(vi.fn(async () => {}))
    const runtime = await startImRuntime({
      settings: () => SETTINGS,
      credentialsPath: CREDENTIALS,
      store,
      ...handlers,
      now: () => NOW,
      buildAdapter: async () => fake.adapter
    })
    await runtime.notifyScheduleFired({
      projectId: 'other-project',
      externalId: 'sched:s2:1',
      text: '早报',
      at: NOW
    })
    expect(store.listProjectEvents('other-project')).toMatchObject([
      { kind: 'note', dedupeKey: 'schedule-writeback:sched:s2:1' }
    ])
    await runtime.stop()
  })

  it('builds one adapter for a duplicated (source, tenant, appId) identity', async () => {
    const first = SETTINGS.connections?.[0]
    if (first === undefined) {
      throw new Error('the fixture has no connection')
    }
    const buildAdapter = vi.fn(async () => fakeAdapter(vi.fn(async () => {})).adapter)
    const runtime = await startImRuntime({
      settings: () => ({ enabled: true, connections: [first, { ...first, id: 'dup' }] }),
      credentialsPath: CREDENTIALS,
      store: makeStore(),
      ...handlers,
      buildAdapter
    })
    expect(buildAdapter).toHaveBeenCalledTimes(1)
    await runtime.stop()
  })

  it('lets a failed stop be retried instead of caching the rejection', async () => {
    let attempts = 0
    const stopped = vi.fn(async () => {})
    const adapter: ImAdapter = {
      canReceive: true,
      start: async () => ({
        stop: async () => {
          attempts += 1
          if (attempts === 1) {
            throw new Error('socket close failed')
          }
          await stopped()
        }
      }),
      send: async () => {}
    }
    const runtime = await startImRuntime({
      settings: () => SETTINGS,
      credentialsPath: CREDENTIALS,
      store: makeStore(),
      ...handlers,
      buildAdapter: async () => adapter
    })
    await expect(runtime.stop()).rejects.toThrow(/could not be stopped/)
    await runtime.stop()
    expect(attempts).toBe(2)
    expect(stopped).toHaveBeenCalledTimes(1)
  })

  it('stops write-back once the master switch is turned off at runtime', async () => {
    let live: StewardImSettings = SETTINGS
    const store = makeStore()
    store.saveImReply({
      externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-3',
      projectId: 'p1',
      source: 'feishu',
      targetJson: JSON.stringify(CHAT),
      createdAt: NOW,
      expiresAt: null
    })
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-3',
      inputJson: '{}'
    })
    const send = vi.fn(async () => {})
    const fake = fakeAdapter(send)
    const runtime = await startImRuntime({
      settings: () => live,
      credentialsPath: CREDENTIALS,
      store,
      ...handlers,
      now: () => NOW,
      buildAdapter: async () => fake.adapter
    })
    live = { enabled: false, connections: SETTINGS.connections }
    await runtime.writeBackAnswer({
      decisionId: claim.id,
      action: 'acknowledge'
    })
    expect(send).not.toHaveBeenCalled()
    expect(
      store
        .listProjectEvents('p1')
        .some(
          (event) => event.dedupeKey === 'im-writeback:im:tenant-a:app-1:feishu:chat-1:day:msg-3'
        )
    ).toBe(true)
    await runtime.stop()
  })

  it('retries the cleanup of a start that failed halfway', async () => {
    let cleanupAttempts = 0
    const first: ImAdapter = {
      canReceive: true,
      start: async () => ({
        stop: async () => {
          cleanupAttempts += 1
          if (cleanupAttempts === 1) {
            throw new Error('close failed once')
          }
        }
      }),
      send: async () => {}
    }
    const second: ImAdapter = {
      canReceive: true,
      start: async () => {
        throw new Error('handshake failed')
      },
      send: async () => {}
    }
    const connections = [
      ...(SETTINGS.connections ?? []),
      {
        ...(SETTINGS.connections?.[0] as NonNullable<StewardImSettings['connections']>[number]),
        id: 'conn-2',
        tenant: 'tenant-b'
      }
    ]
    await expect(
      startImRuntime({
        settings: () => ({ enabled: true, connections }),
        credentialsPath: CREDENTIALS,
        store: makeStore(),
        ...handlers,
        buildAdapter: async (connection) => (connection.id === 'conn-1' ? first : second)
      })
    ).rejects.toThrow(/cleaning up the connections/)
    expect(cleanupAttempts).toBe(2)
  })

  it('fails before opening anything when the credential file is missing', async () => {
    const buildAdapter = vi.fn()
    await expect(
      startImRuntime({
        settings: () => SETTINGS,
        credentialsPath: join(tmpdir(), 'steward-im-runtime-missing.json'),
        store: makeStore(),
        ...handlers,
        buildAdapter
      })
    ).rejects.toThrow(/credentials unavailable \(missing\)/)
    expect(buildAdapter).not.toHaveBeenCalled()
  })

  it('stops write-back together with receiving', async () => {
    const store = makeStore()
    store.saveImReply({
      externalId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-2',
      projectId: 'p1',
      source: 'feishu',
      targetJson: JSON.stringify(CHAT),
      createdAt: NOW,
      expiresAt: null
    })
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'im:tenant-a:app-1:feishu:chat-1:day:msg-2',
      inputJson: '{}'
    })
    const send = vi.fn(async () => {})
    const fake = fakeAdapter(send)
    const runtime = await startImRuntime({
      settings: () => SETTINGS,
      credentialsPath: CREDENTIALS,
      store,
      ...handlers,
      now: () => NOW,
      buildAdapter: async () => fake.adapter
    })
    await runtime.stop()
    await runtime.writeBackAnswer({
      decisionId: claim.id,
      action: 'accept-output'
    })
    expect(send).not.toHaveBeenCalled()
    expect(
      store
        .listProjectEvents('p1')
        .some(
          (event) => event.dedupeKey === 'im-writeback:im:tenant-a:app-1:feishu:chat-1:day:msg-2'
        )
    ).toBe(true)
  })
})

describe('createDegradedImRuntime', () => {
  function claimIm(store: ReturnType<typeof makeStore>, externalId: string): number {
    return store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: externalId,
      inputJson: '{}'
    }).id
  }

  it('keeps skipped write-backs visible, coalesced per project and window', async () => {
    const store = makeStore()
    const first = claimIm(store, 'im:tenant-a:app-1:feishu:chat-1:day:msg-1')
    const second = claimIm(store, 'im:tenant-a:app-1:feishu:chat-1:day:msg-2')
    const runtime = createDegradedImRuntime(store, () => NOW)
    await runtime.writeBackAnswer({ decisionId: first, action: 'acknowledge' })
    await runtime.writeBackAnswer({ decisionId: second, action: 'accept-output' })
    await runtime.notifyScheduleFired({
      projectId: 'p1',
      externalId: 'schedule:s1:1',
      text: 't',
      at: NOW
    })
    // Mutation: build the degraded context without a skip-note window → one note per answered
    // card again, and a long outage buries every other project note.
    const notes = store.listProjectEvents('p1').filter((event) => event.kind === 'note')
    expect(notes).toHaveLength(1)
    expect(notes[0].dedupeKey).toBe('im-writeback-window:p1:472222')
  })
})

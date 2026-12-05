import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { StewardImSettings } from '../../../../shared/steward-settings-types'
import { makeStore, NOW } from '../../router/runner.test-support'
import { thisBuildPrerequisites } from '../build-capabilities'
import { forwardImHandle, startStewardIm } from './im-boot'
import type { ImRuntimeHandle } from './im-runtime'
import { makeImEvent, type ImAck, type ImEvent, type ImIngressHandlers } from './im-types'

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

/** A ledger directory shaped like the real one: `<dir>/ledger.db` beside the credentials file. */
function ledgerFixture(entries: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'steward-im-boot-'))
  writeFileSync(join(dir, 'im-credentials.json'), JSON.stringify({ version: 1, entries }), {
    mode: 0o600
  })
  return join(dir, 'ledger.db')
}

const CREDENTIALS = { 'feishu-main': { source: 'feishu', appSecret: 'secret' } }

function event(): ImEvent {
  const made = makeImEvent({
    messageId: 'om-1',
    text: '@steward fix the build',
    from: { kind: 'feishu-open-id', value: 'ou-1' },
    chat: { tenant: 'tenant-a', appId: 'app-1', source: 'feishu', chatId: 'chat-1' },
    reply: { kind: 'none' },
    messageAt: NOW,
    receivedAt: NOW
  })
  if (made === null) {
    throw new Error('test event is invalid')
  }
  return made
}

describe('startStewardIm', () => {
  it('does nothing at all while the master switch is off', async () => {
    const buildAdapter = vi.fn()
    const started = await startStewardIm({
      settings: () => ({ enabled: false, connections: SETTINGS.connections }),
      ledgerPath: ledgerFixture(CREDENTIALS),
      store: makeStore(),
      submit: vi.fn(),
      buildAdapter
    })
    expect(started).toBeNull()
    expect(buildAdapter).not.toHaveBeenCalled()
  })

  it('delivers an inbound platform message into the ledger and the router', async () => {
    const store = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: 'r::/w', kind: 'git', permissionLevel: 'standard' })
    const delivered: { onEvent: (incoming: ImEvent) => Promise<ImAck> }[] = []
    const buildAdapter = vi.fn(async () => ({
      canReceive: true as const,
      start: async (handlers: ImIngressHandlers) => {
        delivered.push({ onEvent: handlers.onEvent })
        return { stop: async () => {} }
      },
      send: async () => {}
    }))
    const submitted = vi.fn()
    const runtime = await startStewardIm({
      settings: () => SETTINGS,
      ledgerPath: ledgerFixture(CREDENTIALS),
      store,
      submit: submitted,
      capabilities: () => thisBuildPrerequisites(),
      now: () => NOW,
      buildAdapter
    })
    const started = delivered[0]
    if (runtime === null || started === undefined) {
      throw new Error('the fake adapter was not started')
    }
    const message = event()
    expect(await started.onEvent(message)).toBe('accepted')
    expect(submitted).toHaveBeenCalledTimes(1)
    expect(store.getTrigger(message.externalId)).toMatchObject({ state: 'accepted' })
    await runtime.stop()
  })

  it('refuses a delivery once the master switch is turned off at runtime', async () => {
    let live: StewardImSettings = SETTINGS
    const delivered: { onEvent: (incoming: ImEvent) => Promise<ImAck> }[] = []
    const buildAdapter = vi.fn(async () => ({
      canReceive: true as const,
      start: async (handlers: ImIngressHandlers) => {
        delivered.push({ onEvent: handlers.onEvent })
        return { stop: async () => {} }
      },
      send: async () => {}
    }))
    const submitted = vi.fn()
    const store = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: 'r::/w', kind: 'git', permissionLevel: 'standard' })
    const runtime = await startStewardIm({
      settings: () => live,
      ledgerPath: ledgerFixture(CREDENTIALS),
      store,
      submit: submitted,
      now: () => NOW,
      buildAdapter
    })
    const started = delivered[0]
    if (runtime === null || started === undefined) {
      throw new Error('the fake adapter was not started')
    }
    live = { enabled: false, connections: SETTINGS.connections }
    expect(await started.onEvent(event())).toBe('blocked')
    expect(submitted).not.toHaveBeenCalled()
    expect(store.listTriggersByOrigin('p1', 'im:tenant-a:app-1:feishu:chat-1:day')).toEqual([])
    await runtime.stop()
  })

  it('keeps the router alive and makes missing write-back visible when credentials are unusable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'steward-im-boot-'))
    const store = makeStore()
    const runtime = await startStewardIm({
      settings: () => SETTINGS,
      ledgerPath: join(dir, 'ledger.db'),
      store,
      submit: vi.fn(),
      now: () => NOW
    })
    expect(runtime).not.toBeNull()
    await runtime?.notifyScheduleFired({
      projectId: 'p1',
      externalId: 'sched:s1:9',
      text: '早报',
      at: NOW
    })
    expect(store.listProjectEvents('p1')).toMatchObject([
      // A degraded runtime knows every send will be skipped, so its notes coalesce per project and
      // window; the outage stays visible without one near-identical note per due schedule.
      { kind: 'note', dedupeKey: 'im-writeback-window:p1:472222' }
    ])
    await runtime?.stop()
  })
})

describe('forwardImHandle', () => {
  function fakeHandle() {
    return {
      stop: vi.fn(async () => {}),
      writeBackAnswer: vi.fn(async () => {}),
      notifyScheduleFired: vi.fn(async () => {})
    } satisfies ImRuntimeHandle
  }

  it('closes a runtime that arrives after the owner already stopped it', async () => {
    const im = forwardImHandle()
    await im.stop()
    const handle = fakeHandle()
    im.attach(handle)
    // Mutation: attach stores the late handle without closing it → a bot keeps running beside the
    // owner that took the lease away during its start.
    expect(handle.stop).toHaveBeenCalledTimes(1)
    im.attach(null)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('answers write-backs with nothing until a runtime attaches, then delegates to it', async () => {
    const im = forwardImHandle()
    // Before the platform connection exists the entries resolve quietly: the schedule scan and an
    // answer must not wait on, or fail from, an IM half that is still starting.
    await im.host.writeBackAnswer({ decisionId: 1, action: 'accept-output' })
    await im.host.notifyScheduleFired({
      projectId: 'p1',
      externalId: 'sched:s1:1',
      text: 't',
      at: NOW
    })
    const handle = fakeHandle()
    im.attach(handle)
    await im.host.writeBackAnswer({ decisionId: 2, action: 'stop-run' })
    await im.host.notifyScheduleFired({
      projectId: 'p1',
      externalId: 'sched:s1:2',
      text: 't2',
      at: NOW
    })
    expect(handle.writeBackAnswer).toHaveBeenCalledWith({ decisionId: 2, action: 'stop-run' })
    expect(handle.notifyScheduleFired).toHaveBeenCalledWith({
      projectId: 'p1',
      externalId: 'sched:s1:2',
      text: 't2',
      at: NOW
    })
  })

  it('reaches the attached runtime through both stop entries', async () => {
    const im = forwardImHandle()
    const handle = fakeHandle()
    im.attach(handle)
    await im.stop()
    await im.host.stop?.()
    // The router teardown stops the host and the host's own epoch check may stop it again: both must
    // land on the runtime, whose stop is the idempotent half.
    expect(handle.stop).toHaveBeenCalledTimes(2)
  })
})

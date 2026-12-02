import { describe, expect, it } from 'vitest'
import type {
  StewardImConnection,
  StewardImSettings
} from '../../../../shared/steward-settings-types'
import { ImIngressStartError, startImIngress, type ImIngressInput } from './im-ingress'
import type { ImAdapterHandle, ImEvent, ImIngressHandlers, ReceivingImAdapter } from './im-types'

const CONNECTION: StewardImConnection = {
  id: 'conn-1',
  source: 'feishu',
  transport: 'feishu-long-connection',
  tenant: 'tenant-a',
  appId: 'app-1',
  credentialRef: 'cred-1',
  projects: [{ projectId: 'p1', chats: ['chat-1'], allowFrom: [] }]
}

type Fake = {
  adapter: ReceivingImAdapter
  started: number
  stopped: number
  handlers: () => ImIngressHandlers | null
}

function fake(onStop: () => Promise<void> = async () => {}): Fake {
  let handlers: ImIngressHandlers | null = null
  const state = { started: 0, stopped: 0 }
  const adapter: ReceivingImAdapter = {
    canReceive: true,
    async start(next): Promise<ImAdapterHandle> {
      state.started += 1
      handlers = next
      return {
        async stop() {
          state.stopped += 1
          await onStop()
        }
      }
    },
    async send() {}
  }
  return {
    adapter,
    get started() {
      return state.started
    },
    get stopped() {
      return state.stopped
    },
    handlers: () => handlers
  } as Fake
}

const settings = (over: Partial<StewardImSettings> = {}): StewardImSettings => ({
  enabled: true,
  connections: [CONNECTION],
  ...over
})

const event: ImEvent = {
  source: 'feishu',
  externalId: 'im:t:a:feishu:c:th:m',
  originKey: 'im:t:a:feishu:c:th',
  projectHint: null,
  text: 'hello',
  from: { kind: 'feishu-open-id', value: 'u1' },
  chat: { tenant: 't', appId: 'a', source: 'feishu', chatId: 'c', threadId: 'th' },
  reply: { kind: 'none' },
  messageAt: 1,
  receivedAt: 1
}

function input(over: Partial<ImIngressInput> = {}): ImIngressInput {
  return {
    settings: () => settings(),
    adapterFor: () => fake().adapter,
    onEvent: async () => 'accepted',
    onRejected: async () => 'blocked',
    ...over
  }
}

describe('startImIngress', () => {
  it('starts nothing when the IM block is absent or disabled', async () => {
    let factoryCalls = 0
    const handle = await startImIngress(
      input({
        settings: () => undefined,
        adapterFor: () => {
          factoryCalls += 1
          return fake().adapter
        }
      })
    )
    await handle.stop()
    expect(factoryCalls).toBe(0)
  })

  it('starts one adapter per (source, tenant, appId) and stops it', async () => {
    const first = fake()
    const handle = await startImIngress(
      input({
        settings: () => settings({ connections: [CONNECTION, { ...CONNECTION, id: 'conn-2' }] }),
        adapterFor: () => first.adapter
      })
    )
    expect(first.started).toBe(1)
    await handle.stop()
    expect(first.stopped).toBe(1)
  })

  it('forwards the handler and the ack of the delivery pipeline', async () => {
    const fakeAdapter = fake()
    const seen: ImEvent[] = []
    const handle = await startImIngress(
      input({
        adapterFor: () => fakeAdapter.adapter,
        onEvent: async (next) => {
          seen.push(next)
          return 'blocked'
        }
      })
    )
    const handlers = fakeAdapter.handlers()
    expect(handlers).not.toBeNull()
    await expect(handlers?.onEvent(event)).resolves.toBe('blocked')
    expect(seen).toEqual([event])
    await handle.stop()
  })

  it('skips a connection whose adapter cannot be built', async () => {
    let factoryCalls = 0
    const handle = await startImIngress(
      input({
        adapterFor: () => {
          factoryCalls += 1
          return null
        }
      })
    )
    expect(factoryCalls).toBe(1)
    await handle.stop()
  })

  it('stops the adapters it already started when a later start throws', async () => {
    const first = fake()
    let calls = 0
    await expect(
      startImIngress(
        input({
          settings: () =>
            settings({
              connections: [CONNECTION, { ...CONNECTION, id: 'conn-2', appId: 'app-2' }]
            }),
          adapterFor: () => {
            calls += 1
            if (calls === 2) {
              throw new Error('connect failed')
            }
            return first.adapter
          }
        })
      )
    ).rejects.toThrow('connect failed')
    expect(first.stopped).toBe(1)
  })

  it('surfaces a cleanup failure while rolling back a failed start and lets the caller retry', async () => {
    let attempts = 0
    const first = fake(async () => {
      attempts += 1
      if (attempts === 1) {
        throw new Error('close failed')
      }
    })
    let calls = 0
    const failure = await startImIngress(
      input({
        settings: () =>
          settings({
            connections: [CONNECTION, { ...CONNECTION, id: 'conn-2', appId: 'app-2' }]
          }),
        adapterFor: () => {
          calls += 1
          if (calls === 2) {
            throw new Error('connect failed')
          }
          return first.adapter
        }
      })
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ImIngressStartError)
    expect((failure as ImIngressStartError).errors.map(String).join('|')).toContain(
      'connect failed'
    )
    expect(first.stopped).toBe(1)
    await (failure as ImIngressStartError).retryStop()
    expect(first.stopped).toBe(2)
  })

  it('stops every connection, reports a failure, and retries only the one left behind', async () => {
    let badAttempts = 0
    const bad = fake(async () => {
      badAttempts += 1
      if (badAttempts === 1) {
        throw new Error('close failed')
      }
    })
    const good = fake()
    const handle = await startImIngress(
      input({
        settings: () =>
          settings({
            connections: [CONNECTION, { ...CONNECTION, id: 'conn-2', appId: 'app-2' }]
          }),
        adapterFor: (connection) => (connection.appId === 'app-1' ? bad : good).adapter
      })
    )
    await expect(handle.stop()).rejects.toBeInstanceOf(AggregateError)
    expect(bad.stopped).toBe(1)
    expect(good.stopped).toBe(1)
    await handle.stop()
    expect(bad.stopped).toBe(2)
    expect(good.stopped).toBe(1)
  })

  it('stops forwarding new deliveries as soon as stopping begins', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const slow = fake(() => gate)
    const seen: ImEvent[] = []
    const handle = await startImIngress(
      input({
        adapterFor: () => slow.adapter,
        onEvent: async (next) => {
          seen.push(next)
          return 'accepted'
        }
      })
    )
    const handlers = slow.handlers()
    if (handlers === null) {
      throw new Error('adapter was not started')
    }
    const stopping = handle.stop()
    await expect(handlers.onEvent(event)).resolves.toBe('blocked')
    expect(seen).toHaveLength(0)
    release()
    await stopping
  })
})

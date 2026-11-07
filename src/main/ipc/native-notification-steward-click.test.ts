/**
 * Clicking a steward notification must land on the decisions list (§6.5), and it must do so without
 * a worktree or pane: those are what the old click gate keyed on, and a steward notice has neither.
 * The agent/terminal routes are re-asserted here so the widened gate cannot swallow them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotificationDispatchRequest } from '../../shared/notification-settings-types'

type FakeNotification = {
  listeners: Map<string, (...args: unknown[]) => void>
  on: (event: string, listener: (...args: unknown[]) => void) => FakeNotification
  removeListener: (event: string) => FakeNotification
  show: () => void
  close: () => void
}

const mocks = vi.hoisted(() => {
  const instances: FakeNotification[] = []
  class NotificationMock implements FakeNotification {
    static isSupported = (): boolean => true
    listeners = new Map<string, (...args: unknown[]) => void>()
    constructor(public options: Record<string, unknown>) {
      instances.push(this)
    }
    on(event: string, listener: (...args: unknown[]) => void): NotificationMock {
      this.listeners.set(event, listener)
      return this
    }
    removeListener(event: string): NotificationMock {
      this.listeners.delete(event)
      return this
    }
    show(): void {}
    close(): void {}
  }
  return {
    instances,
    NotificationMock,
    send: vi.fn(),
    getWindow: vi.fn()
  }
})

vi.mock('electron', () => ({
  app: { focus: vi.fn() },
  Notification: mocks.NotificationMock
}))
vi.mock('../window/focus-existing-window', () => ({ safelyRevealWindow: vi.fn() }))
vi.mock('../window/foreground-activation-policy', () => ({ isBackgroundLaunch: () => true }))
vi.mock('./ui', () => ({ getTrustedUIRendererWindow: mocks.getWindow }))
vi.mock('./native-notification-lifecycle', () => ({
  activeNotificationsById: new Map(),
  logNativeNotificationFailure: vi.fn(),
  retainNotificationUntilRelease: () => () => {},
  waitForNotificationDisplay: () => Promise.resolve(true)
}))
vi.mock('./notification-permission-probe', () => ({ recordNotificationDeliveryOutcome: vi.fn() }))
vi.mock('./notification-sound-selection', () => ({
  getEffectiveNotificationSoundId: () => 'system'
}))
vi.mock('../notifications/macos-notification-center', () => ({
  macosNotificationIdentity: () => ({})
}))

import { deliverNativeNotification } from './native-notification-delivery'

const SETTINGS = {
  enabled: true,
  agentTaskComplete: true,
  agentNeedsInput: true,
  terminalBell: true,
  customSoundId: 'system'
} as never

function deliver(request: NotificationDispatchRequest): FakeNotification {
  const result = deliverNativeNotification(request, { title: 't', body: 'b' }, SETTINGS)
  expect(result).toEqual({ delivered: true })
  const notification = mocks.instances.at(-1)
  if (!notification) {
    throw new Error('no notification constructed')
  }
  return notification
}

function click(notification: FakeNotification): void {
  const handler = notification.listeners.get('click')
  expect(handler).toBeTypeOf('function')
  handler?.()
}

beforeEach(() => {
  mocks.instances.length = 0
  mocks.send.mockReset()
  mocks.getWindow.mockReturnValue({
    isDestroyed: () => false,
    webContents: { send: mocks.send }
  })
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('steward notification click', () => {
  it('opens the steward on the decisions list without a worktree or pane', () => {
    const notification = deliver({
      source: 'steward-decision',
      stewardNotice: { title: 'A decision needs you', body: 'A session needs your call.' }
    })

    click(notification)

    expect(mocks.send).toHaveBeenCalledWith('ui:openSteward', { focusDecisions: true })
  })

  it('does not attach a click handler to a notification for an unknown subject', () => {
    const notification = deliver({ source: 'agent-task-complete' })
    expect(notification.listeners.get('click')).toBeUndefined()
  })

  it('keeps the terminal route for agent notifications that do carry a pane', () => {
    const notification = deliver({
      source: 'agent-task-complete',
      worktreeId: 'repo::/work/orca',
      paneKey: 'tab-1:0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f'
    })

    click(notification)

    expect(mocks.send).toHaveBeenCalledWith('ui:activateWorktree', {
      repoId: 'repo',
      worktreeId: 'repo::/work/orca'
    })
    expect(mocks.send).toHaveBeenCalledWith(
      'ui:focusTerminal',
      expect.objectContaining({
        tabId: 'tab-1',
        leafId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f'
      })
    )
  })
})

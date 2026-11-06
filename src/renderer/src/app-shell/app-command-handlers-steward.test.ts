import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppState } from '@/store/types'
import type { AppShortcutState, ShortcutDispatchInput } from './app-command-handlers'

const mocks = vi.hoisted(() => ({
  openStewardPage: vi.fn(),
  store: {} as AppState
}))

vi.mock('../store', () => ({
  useAppStore: Object.assign(vi.fn(), { getState: () => mocks.store })
}))

vi.mock('@/lib/floating-workspace-terminal-actions', () => ({
  isFloatingWorkspacePanelFocused: () => false
}))

vi.mock('@/lib/terminal-shortcut-capture-notification', () => ({
  showTerminalShortcutCaptureNotification: vi.fn()
}))

vi.mock('@/lib/right-sidebar-visibility', () => ({
  canShowRightSidebarForView: () => false
}))

vi.mock('@/lib/plugin-command-replacements', () => ({
  runBuiltInOrReplacement: vi.fn((_actionId: string, run: () => void) => run())
}))

import { createAppCommandHandlers } from './app-command-handlers'

function shortcutState(overrides: Partial<AppShortcutState> = {}): AppShortcutState {
  return {
    activeView: 'terminal',
    activeWorktreeId: 'repo::/feature',
    actions: {} as AppShortcutState['actions'],
    creationLayoutActive: false,
    floatingTerminalEnabled: false,
    floatingTerminalOpen: false,
    floatingVisibleTabCount: 0,
    keybindings: {},
    openFloatingWorkspaceMaximized: vi.fn(),
    pluginCommands: [],
    setFloatingTerminalOpen: vi.fn(),
    terminalShortcutPolicy: 'orca-first',
    workspaceChromeActive: true,
    ...overrides
  }
}

function shortcutInput(): ShortcutDispatchInput {
  return { target: null, defaultPrevented: false, preventDefault: vi.fn() }
}

function stewardStore(): AppState {
  mocks.store = { openStewardPage: mocks.openStewardPage } as unknown as AppState
  return mocks.store
}

describe('steward view app command', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('claims the chord and opens the steward view', () => {
    stewardStore()
    const input = shortcutInput()
    const handler = createAppCommandHandlers(shortcutState(), input).get('view.steward')

    expect(handler?.()).toBe(true)
    expect(input.preventDefault).toHaveBeenCalledOnce()
    expect(mocks.openStewardPage).toHaveBeenCalledOnce()
  })

  it('does not steal the chord while the settings view is open', () => {
    stewardStore()
    const input = shortcutInput()
    const handler = createAppCommandHandlers(shortcutState({ activeView: 'settings' }), input).get(
      'view.steward'
    )

    expect(handler?.()).toBe(false)
    expect(input.preventDefault).not.toHaveBeenCalled()
    expect(mocks.openStewardPage).not.toHaveBeenCalled()
  })
})

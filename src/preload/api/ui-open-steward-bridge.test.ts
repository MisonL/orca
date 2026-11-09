import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  send: null as null | ((event: { sender: unknown }, ...args: unknown[]) => void)
}))

vi.mock('electron', () => ({
  ipcRenderer: {
    on: (event: string, listener: (event: { sender: unknown }, ...args: unknown[]) => void) => {
      if (event === 'ui:openSteward') {
        mocks.send = listener
      }
    },
    removeListener: vi.fn()
  }
}))

describe('ui:openSteward preload bridge', () => {
  beforeEach(() => {
    mocks.send = null
  })

  it('hands the ledger-focus intent to the renderer untouched', async () => {
    const { uiStateAndMenuCommandsApi } = await import('./ui-bridge-state-and-menu-commands')
    const received: unknown[] = []
    const unsubscribe = uiStateAndMenuCommandsApi.onOpenSteward((payload) => {
      received.push(payload)
    })

    mocks.send?.({ sender: {} }, { focusDecisions: true })
    mocks.send?.({ sender: {} })

    expect(received).toEqual([{ focusDecisions: true }, undefined])
    unsubscribe()
  })
})

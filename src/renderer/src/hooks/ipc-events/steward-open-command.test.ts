/**
 * The renderer end of "click the notification, land on the decisions list" (§6.5).
 *
 * Both entries run through the same plugin-replacement gate as the `view.steward` shortcut, and the
 * difference between them is one intent: a notification click asks for the decisions list, the
 * shortcut asks for the view.
 */
import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  runBuiltInOrReplacement: vi.fn((_id: string, run: () => void) => run())
}))

vi.mock('@/lib/plugin-command-replacements', () => ({
  runBuiltInOrReplacement: mocks.runBuiltInOrReplacement
}))

import { openStewardFromCommand } from './steward-open-command'

function fakeStore() {
  return { openStewardPage: vi.fn(), openStewardDecisions: vi.fn() }
}

describe('openStewardFromCommand', () => {
  it('opens the view for the shortcut, with no tab intent', () => {
    const store = fakeStore()

    openStewardFromCommand(store)
    openStewardFromCommand(store, {})

    expect(store.openStewardPage).toHaveBeenCalledTimes(2)
    expect(store.openStewardDecisions).not.toHaveBeenCalled()
    expect(mocks.runBuiltInOrReplacement).toHaveBeenCalledWith('view.steward', expect.any(Function))
  })

  it('asks for the decisions list when a notification asks for it', () => {
    const store = fakeStore()

    openStewardFromCommand(store, { focusDecisions: true })

    expect(store.openStewardDecisions).toHaveBeenCalledTimes(1)
    expect(store.openStewardPage).not.toHaveBeenCalled()
  })

  it('lets a replacement command own the action, whatever the intent was', () => {
    const store = fakeStore()
    mocks.runBuiltInOrReplacement.mockImplementationOnce(() => undefined)

    openStewardFromCommand(store, { focusDecisions: true })

    expect(store.openStewardDecisions).not.toHaveBeenCalled()
    expect(store.openStewardPage).not.toHaveBeenCalled()
  })
})

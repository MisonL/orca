import { beforeEach, describe, expect, it } from 'vitest'
import { createUIStore } from '../ui-slice-test-harness'

describe('steward view actions', () => {
  beforeEach(() => {
    // Each test builds a fresh store; this keeps the harness contract explicit.
  })

  it('opens the steward view and records the visit in back/forward history', () => {
    const store = createUIStore()

    store.getState().openStewardPage()

    const state = store.getState()
    expect(state.activeView).toBe('steward')
    expect(state.previousViewBeforeSteward).toBe('terminal')
    expect(state.worktreeNavHistory[state.worktreeNavHistoryIndex]).toBe('steward')
  })

  it('keeps the previous view when re-opened from inside steward and restores it on close', () => {
    const store = createUIStore()
    store.getState().setActiveView('tasks')

    store.getState().openStewardPage()
    store.getState().openStewardPage()
    expect(store.getState().previousViewBeforeSteward).toBe('tasks')

    store.getState().closeStewardPage()
    expect(store.getState().activeView).toBe('tasks')
  })
})

import { describe, expect, it } from 'vitest'
import { createUIStore } from '../ui-slice-test-harness'

describe('steward view actions', () => {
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

describe('steward decision focus', () => {
  it('opens the steward asking for the decisions list, and consuming it is a no-op for navigation', () => {
    const store = createUIStore()
    store.getState().setActiveView('tasks')

    store.getState().openStewardDecisions()
    expect(store.getState().activeView).toBe('steward')
    expect(store.getState().previousViewBeforeSteward).toBe('tasks')
    expect(store.getState().pendingStewardDecisionFocus).toBe(true)

    store.getState().clearPendingStewardDecisionFocus()
    expect(store.getState().pendingStewardDecisionFocus).toBe(false)
    expect(store.getState().activeView).toBe('steward')
  })

  it('keeps the intent when the steward view is already open, so the page can still switch tabs', () => {
    const store = createUIStore()
    store.getState().openStewardPage()

    store.getState().openStewardDecisions()

    expect(store.getState().pendingStewardDecisionFocus).toBe(true)
    expect(store.getState().previousViewBeforeSteward).toBe('terminal')
  })
})

describe('steward attention count', () => {
  it('starts unknown and is published by the resident bridge, never persisted', () => {
    const store = createUIStore()

    // `null` is "nobody has read the ledger yet", not zero: a hidden badge cannot prove silence.
    expect(store.getState().stewardAttentionCount).toBeNull()

    store.getState().setStewardAttentionCount(2)
    expect(store.getState().stewardAttentionCount).toBe(2)

    store.getState().setStewardAttentionCount(null)
    expect(store.getState().stewardAttentionCount).toBeNull()
  })
})

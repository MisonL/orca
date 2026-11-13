/**
 * The router handle the IPC layer reaches (R11-6). The accessor is module-level and exactly one:
 * a start registers the runner it wired, a dispose clears only the handle it installed — a newer
 * router that booted in the meantime must not be unregistered by the old one's teardown.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearRouterActions, getRouterActions, setRouterActions } from './router-actions'

function handle(): { submit: () => Promise<never>; handleHumanAction: () => Promise<void> } {
  return {
    submit: vi.fn(async () => {
      throw new Error('unused')
    }),
    handleHumanAction: vi.fn(async () => undefined)
  }
}

afterEach(() => {
  clearRouterActions()
})

describe('router actions accessor', () => {
  it('starts empty and hands back exactly what was registered', () => {
    expect(getRouterActions()).toBeNull()
    const runner = handle()
    setRouterActions(runner)
    expect(getRouterActions()).toBe(runner)
  })

  it('clears only the handle it was given', () => {
    const first = handle()
    const second = handle()
    setRouterActions(first)
    setRouterActions(second)

    // The old runtime's dispose must not unregister the router that replaced it.
    clearRouterActions(first)
    expect(getRouterActions()).toBe(second)

    clearRouterActions(second)
    expect(getRouterActions()).toBeNull()
  })
})

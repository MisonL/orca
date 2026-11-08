// @vitest-environment happy-dom

/**
 * The sidebar badge (§6.5): a persistent count of what waits for the person, rendered straight from
 * the store field the resident bridge publishes. The button itself no longer reads the ledger — a
 * collapsed sidebar unmounts its buttons, and a listener there would go dark with it.
 */

import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storeMock = vi.hoisted(() => ({
  state: {
    activeView: 'terminal',
    openStewardPage: vi.fn(),
    settings: { showStewardButton: true },
    stewardAttentionCount: null as number | null
  }
}))

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: typeof storeMock.state) => unknown) => selector(storeMock.state)
}))

import { StewardSidebarButton } from '../sidebar/StewardSidebarButton'

beforeEach(() => {
  storeMock.state.activeView = 'terminal'
  storeMock.state.settings = { showStewardButton: true }
  storeMock.state.stewardAttentionCount = null
})

afterEach(() => {
  cleanup()
})

function badgeOf(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[data-steward-badge]')
}

describe('StewardSidebarButton badge', () => {
  it('stays hidden until the bridge has read the ledger at all', () => {
    const { container } = render(<StewardSidebarButton />)

    // `null` is "nobody has read yet", not zero: a hidden badge never shows a count it cannot prove.
    const badge = badgeOf(container)
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toBe('')
    expect(badge?.className).toContain('hidden')
  })

  it('stays hidden when nothing waits', () => {
    storeMock.state.stewardAttentionCount = 0
    const { container } = render(<StewardSidebarButton />)

    expect(badgeOf(container)?.className).toContain('hidden')
  })

  it('shows the number of decisions waiting for a call', () => {
    storeMock.state.stewardAttentionCount = 1
    const { container, getByRole } = render(<StewardSidebarButton />)

    // §10: assistive tech must be able to read "1 decision waits", not just the digit.
    const badge = getByRole('status')
    expect(badge.textContent).toBe('1')
    expect(badge.getAttribute('aria-label')).toBe('1 decision waits for your call')
    expect(badgeOf(container)?.textContent).toBe('1')
  })

  it('says "decisions" once more than one waits (R18: one literal key per number form)', () => {
    storeMock.state.stewardAttentionCount = 2
    const { getByRole } = render(<StewardSidebarButton />)

    const badge = getByRole('status')
    expect(badge.textContent).toBe('2')
    expect(badge.getAttribute('aria-label')).toBe('2 decisions wait for your call')
  })

  it('clamps the digits at 99+ without rounding the announced count', () => {
    storeMock.state.stewardAttentionCount = 105
    const { getByRole } = render(<StewardSidebarButton />)

    const badge = getByRole('status')
    expect(badge.textContent).toBe('99+')
    expect(badge.getAttribute('aria-label')).toBe('105 decisions wait for your call')
    expect(badge.getAttribute('data-multiple-digits')).toBe('true')
  })

  it('follows the bridge: a store update re-renders the badge without touching the ledger', () => {
    const { container, rerender } = render(<StewardSidebarButton />)
    expect(badgeOf(container)?.textContent).toBe('')

    storeMock.state.stewardAttentionCount = 3
    rerender(<StewardSidebarButton />)
    expect(badgeOf(container)?.textContent).toBe('3')
  })
})

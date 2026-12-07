// @vitest-environment happy-dom

/**
 * The tab strip's contract (§7.3): three tabs wired to one panel, one roving tab stop, and plain
 * arrow keys inside the tablist. The ⌥←/→ chord is the page's own shortcut (`use-steward-keyboard`)
 * and is not tested here.
 */

import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { STEWARD_TAB_PANEL_ID, StewardTabs, stewardTabId } from './steward-tabs'

afterEach(() => {
  cleanup()
})

function renderTabs(tab: 'briefing' | 'ledger' | 'decisions' = 'briefing') {
  const onSelect = vi.fn()
  const onToggleSettings = vi.fn()
  const result = render(
    <StewardTabs
      tab={tab}
      showSettings={false}
      onSelect={onSelect}
      onToggleSettings={onToggleSettings}
    />
  )
  return { ...result, onSelect, onToggleSettings }
}

describe('StewardTabs', () => {
  it('points every tab at the panel, and keeps the settings gear out of the tablist', () => {
    const { getByRole, getAllByRole } = renderTabs()
    const tablist = getByRole('tablist')
    const tabs = getAllByRole('tab')
    expect(tabs).toHaveLength(3)
    for (const tab of tabs) {
      expect(tab.getAttribute('aria-controls')).toBe(STEWARD_TAB_PANEL_ID)
    }
    expect(document.getElementById(stewardTabId('briefing'))).toBe(tabs[0])
    // A tablist holds tabs; the gear is a toggle for the settings pane, not a fourth section.
    expect(tablist.querySelector('[aria-pressed]')).toBeNull()
    expect(getByRole('button', { name: 'Steward settings' })).toBeTruthy()
  })

  it('keeps a single roving tab stop on the selected tab', () => {
    const { getByRole } = renderTabs('ledger')
    expect(getByRole('tab', { name: 'Project ledger' }).tabIndex).toBe(0)
    expect(getByRole('tab', { name: 'Briefing' }).tabIndex).toBe(-1)
    expect(getByRole('tab', { name: 'Needs your call' }).tabIndex).toBe(-1)
  })

  it('moves selection and focus with the arrow keys, wrapping at both ends', () => {
    const { getByRole, onSelect } = renderTabs('briefing')
    const briefing = getByRole('tab', { name: 'Briefing' })
    const ledger = getByRole('tab', { name: 'Project ledger' })
    const decisions = getByRole('tab', { name: 'Needs your call' })

    fireEvent.keyDown(briefing, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith('ledger')
    expect(document.activeElement).toBe(ledger)

    fireEvent.keyDown(briefing, { key: 'ArrowLeft' })
    expect(onSelect).toHaveBeenLastCalledWith('decisions')
    expect(document.activeElement).toBe(decisions)

    fireEvent.keyDown(briefing, { key: 'End' })
    expect(onSelect).toHaveBeenLastCalledWith('decisions')
    expect(document.activeElement).toBe(decisions)

    fireEvent.keyDown(briefing, { key: 'Home' })
    expect(onSelect).toHaveBeenLastCalledWith('briefing')
    expect(document.activeElement).toBe(briefing)
  })

  it('leaves keys it does not own alone', () => {
    const { getByRole, onSelect } = renderTabs('briefing')
    fireEvent.keyDown(getByRole('tab', { name: 'Briefing' }), { key: 'ArrowDown' })
    fireEvent.keyDown(getByRole('tab', { name: 'Briefing' }), { key: 'a' })
    expect(onSelect).not.toHaveBeenCalled()
  })
})

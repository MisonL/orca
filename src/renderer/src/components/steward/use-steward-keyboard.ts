/**
 * The §7.3 keyboard rules, as pure functions plus the one handler the page mounts.
 *
 * The brief named this file for the keyboard work; the parts that only make sense attached to the
 * DOM live in the panes — what belongs to the contract (which chord moves where, what the boundaries
 * do) is kept here so it can be asserted without rendering.
 */
import { useCallback } from 'react'
import type React from 'react'
import { STEWARD_TABS, type StewardTab } from './steward-view-types'

/** −1 for "previous", 1 for "next" — the same shape for tabs and list rows. */
export type StewardMove = -1 | 1

/** ⌥←/⌥→ (§7.3) is the only chord that moves between tabs; everything else is left alone. */
export function stewardTabMoveOf(key: string, altKey: boolean): StewardMove | null {
  if (!altKey) {
    return null
  }
  if (key === 'ArrowLeft') {
    return -1
  }
  return key === 'ArrowRight' ? 1 : null
}

/** The tab a move lands on. The three tabs form a cycle (§7.3: 循环切换). */
export function cycleStewardTab(current: StewardTab, move: StewardMove): StewardTab {
  const index = STEWARD_TABS.indexOf(current)
  const next = (index + move + STEWARD_TABS.length) % STEWARD_TABS.length
  return STEWARD_TABS[next] ?? current
}

/** ↑/↓ between sibling rows (§7.3): `null` at the ends — a list stops, it does not wrap. */
export function stewardListMove(current: number, move: StewardMove, count: number): number | null {
  const next = current + move
  return next < 0 || next >= count ? null : next
}

export function stewardListMoveOf(key: string): StewardMove | null {
  if (key === 'ArrowUp') {
    return -1
  }
  return key === 'ArrowDown' ? 1 : null
}

/**
 * Elements that own their arrow keys (a select's popup, a future note field's word motion) keep
 * them: the view-wide chords only act when the focus is on the view's own chrome.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false
  }
  if (target.isContentEditable) {
    return true
  }
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
}

/**
 * The page-level ⌥←/⌥→ handler (§7.3): cycle the three tabs and hand the landing tab to `onSelect`,
 * which persists it (`stewardActiveTab`, straight through `ui.set`).
 */
export function useStewardTabCycleKeys(
  current: StewardTab,
  onSelect: (tab: StewardTab) => void
): (event: React.KeyboardEvent) => void {
  return useCallback(
    (event: React.KeyboardEvent) => {
      const move = stewardTabMoveOf(event.key, event.altKey)
      if (move === null || isEditableTarget(event.target)) {
        return
      }
      event.preventDefault()
      onSelect(cycleStewardTab(current, move))
    },
    [current, onSelect]
  )
}

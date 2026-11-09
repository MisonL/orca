// @vitest-environment happy-dom

/**
 * The §7.3 keyboard contract in its pure form: which chord moves, where it lands, where it stops.
 * The DOM wiring (roving tabindex, Esc back to the list) is asserted in the pane/page suites.
 */
import { describe, expect, it } from 'vitest'
import {
  cycleStewardTab,
  isEditableTarget,
  stewardListMove,
  stewardListMoveOf,
  stewardTabMoveOf
} from './use-steward-keyboard'

describe('stewardTabMoveOf', () => {
  it('reads ⌥←/⌥→ and nothing else', () => {
    expect(stewardTabMoveOf('ArrowRight', true)).toBe(1)
    expect(stewardTabMoveOf('ArrowLeft', true)).toBe(-1)
    expect(stewardTabMoveOf('ArrowRight', false)).toBeNull()
    expect(stewardTabMoveOf('ArrowDown', true)).toBeNull()
    expect(stewardTabMoveOf('a', true)).toBeNull()
  })
})

describe('cycleStewardTab', () => {
  it('walks the three tabs forward and wraps past the last one', () => {
    expect(cycleStewardTab('briefing', 1)).toBe('ledger')
    expect(cycleStewardTab('ledger', 1)).toBe('decisions')
    expect(cycleStewardTab('decisions', 1)).toBe('briefing')
  })

  it('walks back and wraps before the first one', () => {
    expect(cycleStewardTab('decisions', -1)).toBe('ledger')
    expect(cycleStewardTab('ledger', -1)).toBe('briefing')
    expect(cycleStewardTab('briefing', -1)).toBe('decisions')
  })
})

describe('stewardListMove', () => {
  it('steps within the rows and stops at the ends instead of wrapping', () => {
    expect(stewardListMove(0, 1, 3)).toBe(1)
    expect(stewardListMove(1, -1, 3)).toBe(0)
    expect(stewardListMove(0, -1, 3)).toBeNull()
    expect(stewardListMove(2, 1, 3)).toBeNull()
    expect(stewardListMove(0, 1, 0)).toBeNull()
  })
})

describe('stewardListMoveOf', () => {
  it('reads ↑/↓ and nothing else', () => {
    expect(stewardListMoveOf('ArrowDown')).toBe(1)
    expect(stewardListMoveOf('ArrowUp')).toBe(-1)
    expect(stewardListMoveOf('Enter')).toBeNull()
  })
})

describe('isEditableTarget', () => {
  it('claims the elements that own their arrow keys', () => {
    const element = (tag: string, contentEditable = false): Element => {
      const node = document.createElement(tag)
      if (contentEditable) {
        node.setAttribute('contenteditable', 'true')
      }
      return node
    }
    expect(isEditableTarget(element('input'))).toBe(true)
    expect(isEditableTarget(element('textarea'))).toBe(true)
    expect(isEditableTarget(element('select'))).toBe(true)
    expect(isEditableTarget(element('div', true))).toBe(true)
    expect(isEditableTarget(element('button'))).toBe(false)
    expect(isEditableTarget(element('div'))).toBe(false)
    expect(isEditableTarget(null)).toBe(false)
  })
})

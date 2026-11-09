import { describe, expect, it } from 'vitest'
import { isTopLevelView } from './top-level-view'

describe('isTopLevelView', () => {
  it('accepts the steward view', () => {
    expect(isTopLevelView('steward')).toBe(true)
  })

  it('rejects unknown values and inherited prototype keys', () => {
    expect(isTopLevelView('worktrees')).toBe(false)
    expect(isTopLevelView('toString')).toBe(false)
    expect(isTopLevelView(undefined)).toBe(false)
  })
})

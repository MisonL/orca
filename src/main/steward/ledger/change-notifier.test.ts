import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  emitStewardChanged,
  setStewardChangeNotifier,
  type StewardChangeScope
} from './change-notifier'

afterEach(() => {
  setStewardChangeNotifier(null)
  vi.restoreAllMocks()
})

describe('emitStewardChanged', () => {
  it('is silent while no notifier is registered', () => {
    setStewardChangeNotifier(null)
    expect(() => emitStewardChanged('run')).not.toThrow()
    expect(() => emitStewardChanged('project', 'project:r::/tmp/a')).not.toThrow()
    expect(() => emitStewardChanged('all')).not.toThrow()
  })

  it('hands the scope and project id to the registered notifier', () => {
    const seen: [StewardChangeScope, string | undefined][] = []
    setStewardChangeNotifier((scope, projectId) => seen.push([scope, projectId]))

    emitStewardChanged('run')
    emitStewardChanged('project', 'project:r::/tmp/a')
    emitStewardChanged('all')

    expect(seen).toEqual([
      ['run', undefined],
      ['project', 'project:r::/tmp/a'],
      ['all', undefined]
    ])
  })

  it('stops notifying once the notifier is cleared', () => {
    const registered = vi.fn()
    setStewardChangeNotifier(registered)
    emitStewardChanged('run')
    setStewardChangeNotifier(null)
    emitStewardChanged('run')
    expect(registered).toHaveBeenCalledTimes(1)
  })

  it('replaces the previous notifier instead of stacking a second one', () => {
    const first = vi.fn()
    const second = vi.fn()
    setStewardChangeNotifier(first)
    setStewardChangeNotifier(second)
    emitStewardChanged('run')
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('swallows a notifier failure, because a pushed change must never fail the ledger write', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const notifier = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('renderer is gone')
      })
      .mockImplementation(() => {})

    setStewardChangeNotifier(notifier)
    expect(() => emitStewardChanged('run')).not.toThrow()
    expect(error).toHaveBeenCalledTimes(1)

    // The notifier itself is not torn down by one failure: the next write still reaches the UI.
    emitStewardChanged('run')
    expect(notifier).toHaveBeenCalledTimes(2)
  })
})

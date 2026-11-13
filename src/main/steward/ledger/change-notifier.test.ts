import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addStewardChangeListener,
  emitStewardChanged,
  removeStewardChangeListener,
  setStewardChangeNotifier,
  type StewardChangeScope
} from './change-notifier'

const stopListening: (() => void)[] = []

function listen(fn: (scope: StewardChangeScope, projectId?: string) => void): void {
  stopListening.push(addStewardChangeListener(fn))
}

afterEach(() => {
  setStewardChangeNotifier(null)
  for (const stop of stopListening.splice(0)) {
    stop()
  }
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

describe('ledger change listeners', () => {
  it('reaches the UI notifier and every listener once, with the same change', () => {
    const ui: [StewardChangeScope, string | undefined][] = []
    const first: [StewardChangeScope, string | undefined][] = []
    const second: [StewardChangeScope, string | undefined][] = []
    setStewardChangeNotifier((scope, projectId) => ui.push([scope, projectId]))
    listen((scope, projectId) => first.push([scope, projectId]))
    listen((scope, projectId) => second.push([scope, projectId]))

    emitStewardChanged('project', 'p1')

    expect(ui).toEqual([['project', 'p1']])
    expect(first).toEqual([['project', 'p1']])
    expect(second).toEqual([['project', 'p1']])
  })

  it('stops reaching a listener once it is removed, through either the returned function or remove', () => {
    const survivor: string[] = []
    const removed = vi.fn()
    const removedFn = (scope: StewardChangeScope): void => removed(scope)
    addStewardChangeListener(removedFn)
    stopListening.push(addStewardChangeListener((scope) => survivor.push(scope)))

    emitStewardChanged('run')
    // Removed by identity (the other route a wiring has to the same unsubscribe).
    removeStewardChangeListener(removedFn)
    emitStewardChanged('all')

    // The survivor heard both changes; the removed one heard only the first.
    expect(survivor).toEqual(['run', 'all'])
    expect(removed).toHaveBeenCalledTimes(1)
  })

  it('keeps notifying a listener once the UI notifier is cleared or replaced', () => {
    // The router outlives the window that renders the ledger; a cleared UI push target is not a
    // reason to stop judging.
    const listener = vi.fn()
    listen(listener)
    setStewardChangeNotifier(null)
    emitStewardChanged('run')
    setStewardChangeNotifier(() => {})
    emitStewardChanged('run')
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('carries on with the other subscribers when one throws', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ui = vi.fn()
    const survivor = vi.fn()
    setStewardChangeNotifier(ui)
    listen(() => {
      throw new Error('a listener that cannot cope')
    })
    listen(survivor)

    expect(() => emitStewardChanged('run')).not.toThrow()

    expect(ui).toHaveBeenCalledTimes(1)
    expect(survivor).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(
      '[steward] ledger change could not be pushed to a listener:',
      expect.any(Error)
    )
  })

  it('still reaches the listeners when the UI notifier throws', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const listener = vi.fn()
    setStewardChangeNotifier(() => {
      throw new Error('renderer is gone')
    })
    listen(listener)

    expect(() => emitStewardChanged('run')).not.toThrow()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(
      '[steward] ledger change could not be pushed to the UI:',
      expect.any(Error)
    )
  })

  it('unsubscribing from inside a notification does not disturb the rest of it', () => {
    const order: string[] = []
    const stop: (() => void)[] = []
    stop.push(
      addStewardChangeListener(() => {
        order.push('first')
        // A subscriber that leaves while being notified must not skip the one after it.
        for (const unsubscribe of stop.splice(0)) {
          unsubscribe()
        }
      })
    )
    stop.push(addStewardChangeListener(() => order.push('second')))

    emitStewardChanged('run')
    emitStewardChanged('run')

    expect(order).toEqual(['first', 'second'])
  })
})

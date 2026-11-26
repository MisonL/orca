import { describe, expect, it } from 'vitest'
import { UiUpdateFields } from '../../../shared/rpc-contract/client-ui-params'
import { getDefaultPersistedState } from '../../../shared/constants'
import { getPersistedUI } from './ui-state-read'

describe('steward persisted UI fields', () => {
  it('round-trips the tab and last-seen timestamp through validation and load', () => {
    // Validation is the paired-client gate; an unregistered key is rejected, so this fails until the fields are added.
    const accepted = UiUpdateFields.parse({
      stewardActiveTab: 'decisions',
      lastSeenStewardAt: 1_782_000_000_000
    })
    expect(accepted).toEqual({
      stewardActiveTab: 'decisions',
      lastSeenStewardAt: 1_782_000_000_000
    })

    const state = getDefaultPersistedState('/tmp/test-home')
    state.ui = {
      ...state.ui,
      stewardActiveTab: accepted.stewardActiveTab,
      lastSeenStewardAt: accepted.lastSeenStewardAt
    }

    const loaded = getPersistedUI(state, 'steward')
    expect(loaded.stewardActiveTab).toBe('decisions')
    expect(loaded.lastSeenStewardAt).toBe(1_782_000_000_000)
    expect(loaded.activeView).toBe('steward')
  })

  it('rejects an unknown steward tab', () => {
    expect(() => UiUpdateFields.parse({ stewardActiveTab: 'settings' })).toThrow()
  })

  it('round-trips the remembered data source, keeping an unpaired id rather than clearing it', () => {
    // §6.4: the page restores from this field on every open, so it is the wire gate that decides
    // whether a value is storable at all. An id whose environment is gone must survive the round
    // trip: the page resolves it to "this machine" without rewriting it, so re-pairing restores.
    const accepted = UiUpdateFields.parse({ stewardRemoteSource: 'env-gone' })
    expect(accepted).toEqual({ stewardRemoteSource: 'env-gone' })

    const state = getDefaultPersistedState('/tmp/test-home')
    state.ui = { ...state.ui, stewardRemoteSource: accepted.stewardRemoteSource }

    expect(getPersistedUI(state, 'steward').stewardRemoteSource).toBe('env-gone')
    expect(UiUpdateFields.parse({ stewardRemoteSource: 'local' })).toEqual({
      stewardRemoteSource: 'local'
    })
    // An empty id is not a source: it would be stored as a choice the page can never resolve.
    expect(() => UiUpdateFields.parse({ stewardRemoteSource: '' })).toThrow()
  })
})

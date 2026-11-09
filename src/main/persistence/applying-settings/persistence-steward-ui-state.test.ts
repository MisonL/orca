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
})

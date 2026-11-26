/**
 * The remembered steward source (M4 §6.4).
 *
 * Two rules, both about what a restored choice means. The persisted value is an environment id, so
 * "this machine" needs its own spelling rather than an absent field — otherwise choosing this
 * machine again would be indistinguishable from never having chosen at all. And a stored id whose
 * environment is gone (unpaired, or from another profile) must read as "this machine": the page is
 * restored automatically, with no click involved, and a restored page pointed at a steward that no
 * longer exists can only show a refusal.
 */
import { describe, expect, it } from 'vitest'
import {
  LOCAL_STEWARD_SOURCE,
  persistedStewardSourceOf,
  resolveStoredStewardSource,
  stewardRemoteSourceOf
} from './steward-remote-source'

describe('the remembered steward source', () => {
  it('round-trips a chosen environment, and spells this machine out', () => {
    const stored = persistedStewardSourceOf('env-1')
    // Mutation: write nothing for "this machine" → choosing it again leaves the old id in place, and
    // the next open is remote again.
    expect(stored).toBe('env-1')
    expect(stewardRemoteSourceOf(stored)).toBe('env-1')
    expect(persistedStewardSourceOf(null)).toBe(LOCAL_STEWARD_SOURCE)
    expect(stewardRemoteSourceOf(LOCAL_STEWARD_SOURCE)).toBeNull()
  })

  it('reads a missing or malformed value as this machine', () => {
    for (const value of [undefined, null, '', 7, {}, ['env-1'], 'local']) {
      expect(stewardRemoteSourceOf(value)).toBeNull()
    }
  })

  it('opens on the stored environment only while the catalog still has it', () => {
    // Mutation: trust the stored id → an environment unpaired since last time greets every open with
    // a refusal banner and no local view behind it.
    expect(resolveStoredStewardSource('env-1', ['env-1', 'env-2'])).toBe('env-1')
    expect(resolveStoredStewardSource('env-9', ['env-1'])).toBeNull()
    expect(resolveStoredStewardSource('env-1', [])).toBeNull()
    expect(resolveStoredStewardSource('local', ['env-1'])).toBeNull()
    expect(resolveStoredStewardSource(undefined, ['env-1'])).toBeNull()
  })
})

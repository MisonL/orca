import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { snapshotDigestOf } from './steward-m3-digest'

describe('snapshotDigestOf', () => {
  it('is sha256 hex of the exact stored string, the one digest both halves settle with', () => {
    const snapshot = JSON.stringify({ message: 'rotate the deploy key', now: 1_760_000_000_000 })

    expect(snapshotDigestOf(snapshot)).toBe(
      createHash('sha256').update(snapshot, 'utf8').digest('hex')
    )
    expect(snapshotDigestOf(snapshot)).toMatch(/^[a-f0-9]{64}$/)
  })

  it('hashes the bytes it is given: it never parses or re-serializes the JSON', () => {
    expect(snapshotDigestOf('{"a":1,"b":2}')).not.toBe(snapshotDigestOf('{"b":2,"a":1}'))
    expect(snapshotDigestOf('{"a": 1}')).not.toBe(snapshotDigestOf('{"a":1}'))
  })
})

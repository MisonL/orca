/**
 * External identities (M4 §5.1): an event is recorded once, and an object has at most one task in
 * flight. Keys that lose the tenant or the host would merge two people's work, so the cases here
 * pin those segments rather than the happy path alone.
 */
import { describe, expect, it } from 'vitest'
import {
  githubExternalId,
  githubOriginKey,
  imExternalId,
  imOriginKey,
  scheduleExternalId,
  scheduleOriginKey
} from './origin-keys'
import { ADMISSION_PREREQUISITES, missingPrerequisites } from './trigger-model'

const gh = { host: 'github.com', repo: 'acme/app', kind: 'issue' as const, number: 12 }
const im = {
  tenant: 'tenant-a',
  appId: 'app-1',
  source: 'feishu' as const,
  chat: 'general',
  thread: 'thread-1'
}

describe('github keys', () => {
  it('names the object and the event', () => {
    expect(githubOriginKey(gh)).toBe('gh:github.com:acme/app:issue:12')
    expect(githubExternalId(gh, '2026-11-17T10:00:00Z')).toBe(
      'gh:github.com:acme/app:issue:12:2026-11-17T10%3A00%3A00Z'
    )
  })

  it('keeps the host, so an enterprise repo never shares a key with github.com', () => {
    // Mutation: drop the host segment → both keys are `gh:acme/app:issue:12` and two repositories'
    // issues merge into one task.
    expect(githubOriginKey({ ...gh, host: 'github.example.com' })).not.toBe(githubOriginKey(gh))
  })

  it('two deliveries of one issue are one object, two events', () => {
    expect(githubOriginKey(gh)).toBe(githubOriginKey({ ...gh, number: 12 }))
    expect(githubExternalId(gh, 'v1')).not.toBe(githubExternalId(gh, 'v2'))
  })

  it('an empty segment cannot make two objects collide', () => {
    // Mutation: join without escaping → `gh::acme/app:issue:1` and a different object collapse.
    expect(githubOriginKey({ ...gh, host: '' })).not.toBe(githubOriginKey({ ...gh, host: '~x' }))
    expect(githubOriginKey({ ...gh, host: '' }).split(':')).toHaveLength(5)
  })
})

describe('im keys', () => {
  it('a field that is literally `~` cannot land on an empty field’s key', () => {
    // The empty segment's placeholder must be a value no field can spell. Mutation: return the bare
    // `~` → an empty host and a host named `~` produce the same key, and two objects merge.
    const emptyHost = githubOriginKey({ ...gh, host: '' })
    const tildeHost = githubOriginKey({ ...gh, host: '~' })
    expect(emptyHost).not.toBe(tildeHost)
  })

  it('names the object and the message', () => {
    expect(imOriginKey(im)).toBe('im:tenant-a:app-1:feishu:general:thread-1')
    expect(imExternalId(im, 'om-123')).toBe('im:tenant-a:app-1:feishu:general:thread-1:om-123')
  })

  it('keeps the tenant and the app, so a chat name never merges tenants', () => {
    // Mutation: drop tenant → two tenants' `general` chats share one object.
    expect(imOriginKey({ ...im, tenant: 'tenant-b' })).not.toBe(imOriginKey(im))
    // Mutation: drop appId → two bots in one tenant share one object.
    expect(imOriginKey({ ...im, appId: 'app-2' })).not.toBe(imOriginKey(im))
  })

  it('a thread is the object, not the message', () => {
    expect(imOriginKey(im)).toBe(imOriginKey({ ...im, thread: 'thread-1' }))
    expect(imOriginKey({ ...im, thread: 'thread-2' })).not.toBe(imOriginKey(im))
  })
})

describe('schedule keys', () => {
  it('names the schedule and one occurrence of it', () => {
    expect(scheduleOriginKey('morning')).toBe('sched:morning')
    expect(scheduleExternalId('morning', 1_700_000_000_000)).toBe('sched:morning:1700000000000')
  })

  it('a schedule is its own object, distinct from a same-named github repo', () => {
    expect(scheduleOriginKey('acme/app')).not.toBe(githubOriginKey({ ...gh, repo: 'acme/app' }))
  })
})

describe('the admission gate (C-M4-21)', () => {
  it('lists every prerequisite this build knows', () => {
    expect(ADMISSION_PREREQUISITES).toHaveLength(6)
  })

  it('names exactly the ones that are missing', () => {
    const have = new Set(ADMISSION_PREREQUISITES.filter((p) => p !== 'update-continuity'))
    // Mutation: answer `[]` whenever any one prerequisite is present → an event dispatches with no
    // upgrade-continuity proof, which is the case C-M4-21 exists to stop.
    expect(missingPrerequisites(have)).toEqual(['update-continuity'])
    expect(missingPrerequisites(new Set(ADMISSION_PREREQUISITES))).toEqual([])
  })
})

import { describe, expect, it } from 'vitest'
import { githubExternalId, githubOriginKey, type GithubOrigin } from './origin-keys'
import { issueEventsFrom, parseGithubRepoRef, runEventsFrom } from './github-adapter-parse'

const repo = { host: 'github.com', ownerRepo: 'acme/app' }
const origin = (kind: GithubOrigin['kind'], number: number | string): GithubOrigin => ({
  host: repo.host,
  repo: repo.ownerRepo,
  kind,
  number
})

describe('parseGithubRepoRef', () => {
  it('keeps an explicit host, and defaults a bare owner/repo to github.com', () => {
    expect(parseGithubRepoRef('git.example.com/acme/app')).toEqual({
      host: 'git.example.com',
      ownerRepo: 'acme/app'
    })
    expect(parseGithubRepoRef('acme/app')).toEqual({ host: 'github.com', ownerRepo: 'acme/app' })
  })

  it('refuses a shape that cannot be a [host/]owner/repo reference', () => {
    expect(parseGithubRepoRef('')).toBeNull()
    expect(parseGithubRepoRef('acme')).toBeNull()
    expect(parseGithubRepoRef('acme/app/extra/segments')).toBeNull()
    expect(parseGithubRepoRef('/acme/app')).toBeNull()
  })
})

describe('issueEventsFrom', () => {
  const assigned = JSON.stringify([
    { number: 12, title: 'flaky build', updatedAt: '2026-12-01T10:00:00Z', url: 'u' }
  ])

  it('reads an assigned issue as an event on the issue object', () => {
    const events = issueEventsFrom(assigned, repo, 'assigned')
    expect(events).toHaveLength(1)
    const [event] = events
    expect(event?.originKey).toBe(githubOriginKey(origin('issue', 12)))
    expect(event?.externalId).toBe(githubExternalId(origin('issue', 12), '2026-12-01T10:00:00Z'))
    expect(event?.summary).toContain('flaky build')
    expect(event?.summary).toContain('12')
  })

  it('names the same issue and delivery from a mention list, so the two polls dedupe', () => {
    const mentioned = JSON.stringify([
      { number: 12, title: 'flaky build', updatedAt: '2026-12-01T10:00:00Z', url: 'u' }
    ])
    const [assignedEvent] = issueEventsFrom(assigned, repo, 'assigned')
    const [mentionEvent] = issueEventsFrom(mentioned, repo, 'mention')
    expect(mentionEvent?.externalId).toBe(assignedEvent?.externalId)
    expect(mentionEvent?.originKey).toBe(assignedEvent?.originKey)
  })

  it('carries the author and labels the watch filters read', () => {
    const withMetadata = JSON.stringify([
      {
        number: 12,
        title: 'flaky build',
        updatedAt: '2026-12-01T10:00:00Z',
        author: { login: 'Alice', id: 1 },
        labels: [{ name: 'bug', color: 'f00' }, { name: 'p1' }, 'nope']
      }
    ])
    const [event] = issueEventsFrom(withMetadata, repo, 'assigned')
    expect(event?.author).toBe('Alice')
    expect(event?.labels).toEqual(['bug', 'p1'])
  })

  it('leaves the author unknown and the labels empty when the answer does not carry them', () => {
    const [event] = issueEventsFrom(assigned, repo, 'assigned')
    expect(event?.author).toBeNull()
    expect(event?.labels).toEqual([])
  })

  it('skips entries that do not carry what the key needs, and unreadable output is no events', () => {
    expect(
      issueEventsFrom(
        JSON.stringify([{ number: 12 }, { title: 'no number' }, 'nope']),
        repo,
        'assigned'
      )
    ).toEqual([])
    expect(issueEventsFrom('not json', repo, 'assigned')).toEqual([])
    expect(issueEventsFrom(JSON.stringify({ number: 1 }), repo, 'assigned')).toEqual([])
  })
})

describe('runEventsFrom', () => {
  const failures = JSON.stringify([
    {
      databaseId: 9001,
      attempt: 2,
      headSha: 'abc123',
      displayTitle: 'unit tests',
      workflowName: 'CI',
      updatedAt: '2026-12-01T11:00:00Z',
      conclusion: 'failure',
      url: 'u'
    }
  ])

  it('carries no author or labels: the filters are issue rules', () => {
    const [event] = runEventsFrom(failures, repo, 'main')
    expect(event?.author).toBeNull()
    expect(event?.labels).toEqual([])
  })

  it('reads a failed run as an event about its branch, distinct per run attempt', () => {
    const [event] = runEventsFrom(failures, repo, 'main')
    expect(event?.originKey).toBe(githubOriginKey(origin('run', 'main')))
    expect(event?.externalId).toBe(githubExternalId(origin('run', 'main'), '9001:2'))
    expect(event?.summary).toContain('main')
    expect(event?.summary).toContain('CI')
  })

  it('falls back to the run id when the attempt is missing, and skips entries without a run id', () => {
    const [withoutAttempt] = runEventsFrom(
      JSON.stringify([{ databaseId: 9001, conclusion: 'failure' }]),
      repo,
      'main'
    )
    expect(withoutAttempt?.externalId).toBe(githubExternalId(origin('run', 'main'), '9001'))
    expect(runEventsFrom(JSON.stringify([{ conclusion: 'failure' }]), repo, 'main')).toEqual([])
  })
})

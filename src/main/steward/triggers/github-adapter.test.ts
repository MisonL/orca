import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { StewardGithubSettings } from '../../../shared/steward-settings-types'
import { githubExternalId, githubOriginKey, type GithubOrigin } from './origin-keys'
import { runGithubPass, startGithubScan, type GhRunner } from './github-adapter'
import { makeStore, NOW } from '../router/runner.test-support'
import type { LedgerStore } from '../ledger/store'
import { thisBuildPrerequisites } from './build-capabilities'

const MINUTE = 60_000
const REPO = { host: 'github.com', ownerRepo: 'acme/app' }
const origin = (kind: GithubOrigin['kind'], number: number | string): GithubOrigin => ({
  host: REPO.host,
  repo: REPO.ownerRepo,
  kind,
  number
})

function bootProject(store: LedgerStore): void {
  store.upsertProject({ id: 'p1', worktreeId: 'r::/w', kind: 'git', permissionLevel: 'standard' })
}

const ISSUE = JSON.stringify([
  { number: 12, title: 'flaky build', updatedAt: '2026-12-01T10:00:00Z', url: 'u' }
])

/** A `gh` double answering by the subcommand path; `overrides` lets a case break one answer. */
function gh(
  answers: { issues?: string; mentions?: string; branch?: string; runs?: string } = {},
  calls: string[][] = []
): GhRunner {
  return async (args) => {
    calls.push([...args])
    const joined = args.join(' ')
    if (joined.startsWith('issue list')) {
      return { stdout: answers.issues ?? '[]' }
    }
    if (joined.startsWith('search issues')) {
      return { stdout: answers.mentions ?? '[]' }
    }
    if (joined.startsWith('repo view')) {
      if (answers.branch === undefined) {
        throw new Error('repo view refused')
      }
      return { stdout: answers.branch }
    }
    if (joined.startsWith('run list')) {
      return { stdout: answers.runs ?? '[]' }
    }
    throw new Error(`unexpected gh call: ${joined}`)
  }
}

function settings(over: Partial<StewardGithubSettings> = {}): StewardGithubSettings {
  return {
    enabled: true,
    watches: [{ projectId: 'p1', repo: 'acme/app', ci: false }],
    ...over
  }
}

function passInput(
  store: LedgerStore,
  over: Partial<Parameters<typeof runGithubPass>[0]> = {}
): Parameters<typeof runGithubPass>[0] & { submitted: RouterTrigger[] } {
  const submitted: RouterTrigger[] = []
  return {
    store,
    settings: () => settings(),
    runGh: gh({ issues: ISSUE }),
    capabilities: thisBuildPrerequisites,
    submit: (trigger) => submitted.push(trigger),
    now: () => NOW,
    ...over,
    submitted
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('runGithubPass', () => {
  it('records an assigned issue once and hands the event to the router', async () => {
    const store = makeStore()
    bootProject(store)
    const input = passInput(store)

    await runGithubPass(input, NOW)

    const issue = origin('issue', 12)
    const originKey = githubOriginKey(issue)
    const rows = store.listTriggersByOrigin('p1', originKey)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ source: 'github', state: 'accepted' })
    const externalId = githubExternalId(issue, '2026-12-01T10:00:00Z')
    expect(input.submitted).toHaveLength(1)
    expect(input.submitted[0]).toMatchObject({
      kind: 'external',
      id: externalId,
      projectId: 'p1',
      source: 'github',
      originKey
    })
    expect(input.submitted[0]?.kind === 'external' && input.submitted[0].summary).toContain(
      'flaky build'
    )

    // A re-poll of the same delivery changes nothing: one row, one dispatch.
    await runGithubPass(input, NOW + MINUTE)
    expect(store.listTriggersByOrigin('p1', originKey)).toHaveLength(1)
    expect(input.submitted).toHaveLength(1)
  })

  it('treats a new updated time as a new delivery on the same object', async () => {
    const store = makeStore()
    bootProject(store)
    const input = passInput(store)
    await runGithubPass(input, NOW)

    const updated = JSON.stringify([
      { number: 12, title: 'flaky build', updatedAt: '2026-12-02T10:00:00Z', url: 'u' }
    ])
    await runGithubPass(
      passInput(store, { runGh: gh({ issues: updated }), submit: input.submit, now: () => NOW }),
      NOW + MINUTE
    )

    const rows = store.listTriggersByOrigin('p1', githubOriginKey(origin('issue', 12)))
    expect(rows).toHaveLength(2)
    expect(input.submitted).toHaveLength(2)
  })

  it('records an event for a project the ledger does not hold, and dispatches nothing', async () => {
    const store = makeStore()
    const input = passInput(store, {
      settings: () => settings({ watches: [{ projectId: 'p9', repo: 'acme/app', ci: false }] })
    })

    await runGithubPass(input, NOW)

    const externalId = githubExternalId(origin('issue', 12), '2026-12-01T10:00:00Z')
    expect(store.getTrigger(externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'project-unknown'
    })
    expect(input.submitted).toEqual([])
  })

  it('records a missing prerequisite on every event and dispatches nothing', async () => {
    const store = makeStore()
    bootProject(store)
    const input = passInput(store, { capabilities: () => ({ known: false }) })

    await runGithubPass(input, NOW)

    const externalId = githubExternalId(origin('issue', 12), '2026-12-01T10:00:00Z')
    expect(store.getTrigger(externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'prerequisite-missing'
    })
    expect(input.submitted).toEqual([])
  })

  it('reads a failed default-branch run as an event about its branch', async () => {
    const store = makeStore()
    bootProject(store)
    const runs = JSON.stringify([
      {
        databaseId: 9001,
        attempt: 1,
        displayTitle: 'unit',
        workflowName: 'CI',
        updatedAt: '2026-12-01T11:00:00Z',
        conclusion: 'failure'
      }
    ])
    const input = passInput(store, {
      settings: () => settings({ watches: [{ projectId: 'p1', repo: 'acme/app', ci: true }] }),
      runGh: gh({ branch: 'main\n', runs })
    })

    await runGithubPass(input, NOW)

    const originKey = githubOriginKey(origin('run', 'main'))
    const rows = store.listTriggersByOrigin('p1', originKey)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.summary).toContain('main')
    expect(rows[0]?.summary).toContain('CI')
    expect(input.submitted).toHaveLength(1)
  })

  it('keeps polling the issue lists when the default-branch lookup fails', async () => {
    const store = makeStore()
    bootProject(store)
    const input = passInput(store, {
      settings: () => settings({ watches: [{ projectId: 'p1', repo: 'acme/app', ci: true }] }),
      runGh: gh({ issues: ISSUE, branch: undefined })
    })

    const summary = await runGithubPass(input, NOW)

    expect(summary.failed).not.toEqual([])
    expect(input.submitted).toHaveLength(1)
  })

  it('polls a repository once even when two watches name it', async () => {
    const store = makeStore()
    bootProject(store)
    const calls: string[][] = []
    const input = passInput(store, {
      settings: () =>
        settings({
          watches: [
            { projectId: 'p1', repo: 'acme/app', ci: false },
            { projectId: 'p9', repo: 'acme/app', ci: false }
          ]
        }),
      runGh: gh({ issues: ISSUE }, calls)
    })

    await runGithubPass(input, NOW)

    // One issue list, one mention search; the second watch reuses neither a second poll nor a
    // second identity for the same delivery.
    expect(calls).toHaveLength(2)
    expect(input.submitted).toHaveLength(1)
  })

  it('selects issue events by the watch labels, without recording what it drops', async () => {
    const store = makeStore()
    bootProject(store)
    const labelled = JSON.stringify([
      {
        number: 12,
        title: 't',
        updatedAt: '2026-12-01T10:00:00Z',
        labels: [{ name: 'bug' }],
        author: { login: 'alice' }
      }
    ])
    const input = passInput(store, {
      settings: () =>
        settings({
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false, labels: ['p1'] }]
        }),
      runGh: gh({ issues: labelled })
    })

    await runGithubPass(input, NOW)

    // Selection, not admission: a label miss is never an event of this watch, so nothing is recorded
    // and nothing is dispatched — unlike an author miss, which is the allow-list and is recorded.
    expect(store.listTriggersByOrigin('p1', githubOriginKey(origin('issue', 12)))).toEqual([])
    expect(input.submitted).toEqual([])
  })

  it('lets a labelled issue through when it carries a watched label', async () => {
    const store = makeStore()
    bootProject(store)
    const labelled = JSON.stringify([
      {
        number: 12,
        title: 't',
        updatedAt: '2026-12-01T10:00:00Z',
        labels: [{ name: 'bug' }, { name: 'later' }],
        author: { login: 'alice' }
      }
    ])
    const input = passInput(store, {
      settings: () =>
        settings({
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false, labels: ['bug', 'p1'] }]
        }),
      runGh: gh({ issues: labelled })
    })

    await runGithubPass(input, NOW)

    expect(input.submitted).toHaveLength(1)
  })

  it('treats the authors list as an allow-list: a stranger’s issue is recorded not-authorized', async () => {
    const store = makeStore()
    bootProject(store)
    const byBob = JSON.stringify([
      { number: 12, title: 't', updatedAt: '2026-12-01T10:00:00Z', author: { login: 'bob' } }
    ])
    const input = passInput(store, {
      settings: () =>
        settings({
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false, actors: ['alice'] }]
        }),
      runGh: gh({ issues: byBob })
    })

    await runGithubPass(input, NOW)

    // The allow-list reuses the admission contract (§5.3 #1's rule, GitHub flavour): the row exists,
    // says why it was skipped, and the router is never handed the event.
    const externalId = githubExternalId(origin('issue', 12), '2026-12-01T10:00:00Z')
    expect(store.getTrigger(externalId)).toMatchObject({
      state: 'skipped',
      skipReason: 'not-authorized'
    })
    expect(input.submitted).toEqual([])
  })

  it('compares authors case-insensitively and trims the configured list', async () => {
    const store = makeStore()
    bootProject(store)
    // The configured login needs both the trim and the lowercase, and the event's login needs its
    // own lowercase: removing any one normalization turns this case red.
    const byAlice = JSON.stringify([
      { number: 12, title: 't', updatedAt: '2026-12-01T10:00:00Z', author: { login: 'ALICE' } }
    ])
    const input = passInput(store, {
      settings: () =>
        settings({
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false, actors: [' Alice '] }]
        }),
      runGh: gh({ issues: byAlice })
    })

    await runGithubPass(input, NOW)

    expect(input.submitted).toHaveLength(1)
  })

  it('applies no author rule to CI events: their trust is the default branch itself', async () => {
    const store = makeStore()
    bootProject(store)
    const runs = JSON.stringify([
      {
        databaseId: 9001,
        attempt: 1,
        displayTitle: 'unit',
        workflowName: 'CI',
        updatedAt: '2026-12-01T11:00:00Z',
        conclusion: 'failure'
      }
    ])
    const input = passInput(store, {
      settings: () =>
        settings({
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: true, actors: ['alice'] }]
        }),
      runGh: gh({ branch: 'main\n', runs })
    })

    await runGithubPass(input, NOW)

    expect(input.submitted).toHaveLength(1)
  })

  it('matches labels case-insensitively, as GitHub itself matches label names', async () => {
    const store = makeStore()
    bootProject(store)
    const labelled = JSON.stringify([
      {
        number: 12,
        title: 't',
        updatedAt: '2026-12-01T10:00:00Z',
        labels: [{ name: 'bug' }],
        author: { login: 'alice' }
      }
    ])
    const input = passInput(store, {
      settings: () =>
        settings({
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false, labels: ['Bug'] }]
        }),
      runGh: gh({ issues: labelled })
    })

    await runGithubPass(input, NOW)

    // GitHub labels are case-insensitively unique and matched case-insensitively, so an exact-case
    // comparison would silently select nothing for a watch whose label is typed differently.
    expect(input.submitted).toHaveLength(1)
  })

  it('does not claim "没有派发" when re-adjudicating an event an earlier poll delivered', async () => {
    const store = makeStore()
    bootProject(store)
    const byAlice = JSON.stringify([
      { number: 12, title: 't', updatedAt: '2026-12-01T10:00:00Z', author: { login: 'alice' } }
    ])
    const first = passInput(store, {
      settings: () =>
        settings({
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false, actors: ['alice'] }]
        }),
      runGh: gh({ issues: byAlice })
    })
    await runGithubPass(first, NOW)
    expect(first.submitted).toHaveLength(1)

    // The allow-list is tightened; the same issue (same updatedAt, same externalId) re-poll returns
    // not-authorized. The refusal must not write a "没有派发" card: that work already ran, and the
    // ledger row still says accepted.
    const second = passInput(store, {
      settings: () =>
        settings({
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false, actors: ['bob'] }]
        }),
      runGh: gh({ issues: byAlice })
    })
    await runGithubPass(second, NOW)

    expect(second.submitted).toEqual([])
    expect(store.listProjectEvents('p1')).toEqual([])
  })

  it('treats a malformed filter list as a broken watch and reports it, never as "accept everyone"', async () => {
    const store = makeStore()
    bootProject(store)
    // A hand-edited profile can hold any JSON; `actors` as a bare string used to normalize to an
    // empty allow-list, silently admitting everyone.
    const malformed = JSON.parse(
      '{"enabled":true,"watches":[{"projectId":"p1","repo":"acme/app","ci":false,"actors":"mallory"}]}'
    )
    const input = passInput(store, {
      settings: () => malformed,
      runGh: gh({ issues: ISSUE })
    })

    await runGithubPass(input, NOW)

    expect(input.submitted).toEqual([])
    expect(store.listTriggersByOrigin('p1', githubOriginKey(origin('issue', 12)))).toEqual([])
    const events = store.listProjectEvents('p1')
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toContain('actors')
  })

  it('waits when the shared PR-refresh budget says to wait, and polls nothing', async () => {
    const store = makeStore()
    bootProject(store)
    const calls: string[][] = []
    const input = passInput(store, {
      runGh: gh({ issues: ISSUE }, calls),
      budgetDelayMs: () => 10_000
    })

    const summary = await runGithubPass(input, NOW)

    expect(summary.deferred).toBe(true)
    expect(calls).toEqual([])
    expect(input.submitted).toEqual([])
  })

  it('polls nothing inside a dark wake', async () => {
    const store = makeStore()
    bootProject(store)
    const calls: string[][] = []
    const input = passInput(store, { runGh: gh({ issues: ISSUE }, calls), settled: () => false })

    await runGithubPass(input, NOW)

    expect(calls).toEqual([])
    expect(input.submitted).toEqual([])
  })

  it('never polls without an enabled settings block', async () => {
    const store = makeStore()
    bootProject(store)
    const calls: string[][] = []
    const runner = gh({ issues: ISSUE }, calls)

    await runGithubPass(passInput(store, { settings: () => undefined, runGh: runner }), NOW)
    await runGithubPass(
      passInput(store, { settings: () => settings({ enabled: false }), runGh: runner }),
      NOW
    )

    expect(calls).toEqual([])
  })

  it('reports an unusable repository reference once, and polls nothing', async () => {
    const store = makeStore()
    bootProject(store)
    const calls: string[][] = []
    const input = passInput(store, {
      settings: () => settings({ watches: [{ projectId: 'p1', repo: 'not-a-repo' }] }),
      runGh: gh({ issues: ISSUE }, calls)
    })

    await runGithubPass(input, NOW)
    await runGithubPass(input, NOW + MINUTE)

    expect(calls).toEqual([])
    expect(store.listProjectEvents('p1').filter((event) => !event.handled)).toHaveLength(1)
  })
})

describe('startGithubScan', () => {
  it('polls on its configured period, not on every tick', async () => {
    vi.useFakeTimers()
    const store = makeStore()
    bootProject(store)
    const calls: string[][] = []
    const input = passInput(store, {
      runGh: gh({ issues: ISSUE }, calls),
      settings: () => settings({ pollMinutes: 5 }),
      now: () => Date.now(),
      intervalMs: MINUTE
    })

    const stop = startGithubScan(input)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(calls.length).toBeGreaterThan(0)
    const afterFirst = calls.length

    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    expect(calls.length).toBe(afterFirst)

    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(calls.length).toBeGreaterThan(afterFirst)
    stop()
  })
})

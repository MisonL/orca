/**
 * The suggestions a look writes (M5 §4.7, D-M5-8): one transaction per write that checks identity,
 * the run's open outcome, this run's budget of three, key uniqueness and the 30-day dismissal window
 * — and the lifecycle a person drives afterwards (dismiss, start, and the pass's own expiry).
 */
import { describe, expect, it } from 'vitest'
import { makeStore } from './store-router-fixtures.test-support'

const NOW = 1_700_000_000_000
const DAY = 24 * 60 * 60 * 1000

type Store = ReturnType<typeof makeStore>

function seedTask(
  s: Store,
  input: { id?: string; source?: 'look-around' | undefined } = {}
): string {
  s.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
  const id = input.id ?? 't1'
  s.createTask({
    id,
    projectId: 'p1',
    goal: 'g',
    acceptance: 'a',
    attemptCount: 1,
    ...(input.source === undefined ? {} : { source: input.source })
  })
  return id
}

function suggest(
  s: Store,
  input: Partial<{
    taskId: string
    runId: string
    title: string
    why: string
    ask: string
    link: string | null
    now: number
  }> = {}
): ReturnType<Store['suggestForRun']> {
  return s.suggestForRun({
    taskId: input.taskId ?? 't1',
    runId: input.runId ?? 'r1',
    title: input.title ?? 'a suggestion',
    why: input.why ?? 'because',
    ask: input.ask ?? 'do it',
    link: input.link ?? null,
    now: input.now ?? NOW
  })
}

describe('suggestForRun', () => {
  it('writes an open suggestion for a look task whose run has no outcome yet', () => {
    const s = makeStore()
    seedTask(s, { source: 'look-around' })
    expect(suggest(s)).toMatchObject({ written: true })
    expect(s.listSuggestions('p1')).toMatchObject([
      { runId: 'r1', title: 'a suggestion', status: 'open' }
    ])
  })

  it('refuses anything that is not a look task', () => {
    const s = makeStore()
    seedTask(s)
    // Mutation: check the trigger instead of the task row → any caller can write into the ledger.
    expect(suggest(s)).toEqual({ written: false, reason: 'not-look' })
  })

  it('refuses once the run already has an outcome', () => {
    const s = makeStore()
    seedTask(s, { source: 'look-around' })
    const claim = s.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: 'r1',
      triggerId: 'seed:outcome',
      inputJson: '{}'
    })
    s.settleAcceptance({
      decisionId: claim.id,
      outcome: {
        runId: 'r1',
        taskId: 't1',
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: NOW
      }
    })
    expect(suggest(s)).toEqual({ written: false, reason: 'outcome-settled' })
  })

  it('keeps three suggestions per run and refuses the fourth', () => {
    const s = makeStore()
    seedTask(s, { source: 'look-around' })
    for (const title of ['one', 'two', 'three']) {
      expect(suggest(s, { title })).toMatchObject({ written: true })
    }
    expect(suggest(s, { title: 'four' })).toEqual({ written: false, reason: 'limit' })
  })

  it('normalizes the key, so one suggestion spelled two ways is written once', () => {
    const s = makeStore()
    seedTask(s, { source: 'look-around' })
    // The design's example pair: scheme case, host case, trailing slash and fragment differ; path case does not.
    expect(suggest(s, { link: 'HTTPS://GitHub.com/a/b/', title: 'first spelling' })).toMatchObject({
      written: true
    })
    // Mutation: skip normalization → the same object slips past the dismissal window forever.
    expect(
      suggest(s, { link: 'https://github.com/a/b#section', title: 'second spelling' })
    ).toEqual({ written: false, reason: 'duplicate' })
    // Titles normalize by trimming, with no link to name the object.
    expect(suggest(s, { title: '  spaced  ' })).toMatchObject({ written: true })
    expect(suggest(s, { title: 'spaced' })).toEqual({ written: false, reason: 'duplicate' })
  })

  it('honours the 30-day dismissal window and reallows the key on day 31', () => {
    const s = makeStore()
    seedTask(s, { source: 'look-around' })
    const written = suggest(s, { title: 'dismiss me' })
    if (!written.written) {
      throw new Error('the seed suggestion was refused')
    }
    expect(s.dismissSuggestion('p1', written.id, NOW + 1000)).toBe(true)
    // Mutation: drop the window check → a dismissed suggestion returns the next day.
    expect(suggest(s, { title: 'dismiss me', runId: 'r2', now: NOW + 30 * DAY })).toEqual({
      written: false,
      reason: 'dismissed-window'
    })
    expect(suggest(s, { title: 'dismiss me', runId: 'r2', now: NOW + 31 * DAY })).toMatchObject({
      written: true
    })
  })

  it('refuses secret-like text, empty fields and over-long fields', () => {
    const s = makeStore()
    seedTask(s, { source: 'look-around' })
    expect(suggest(s, { title: 'rotate the api_key = sk live key' })).toEqual({
      written: false,
      reason: 'invalid'
    })
    expect(suggest(s, { why: '   ' })).toEqual({ written: false, reason: 'invalid' })
    expect(suggest(s, { ask: 'x'.repeat(501) })).toEqual({ written: false, reason: 'invalid' })
    expect(suggest(s, { link: 'not a url' })).toEqual({ written: false, reason: 'invalid' })
  })
})

describe('the suggestion lifecycle', () => {
  function twoOpen(s: Store): void {
    seedTask(s, { source: 'look-around' })
    suggest(s, { title: 'first' })
    suggest(s, { title: 'second', now: NOW + 1000 })
  }

  it('lists open suggestions newest first and drops the dismissed one', () => {
    const s = makeStore()
    twoOpen(s)
    expect(s.listSuggestions('p1').map((row) => row.title)).toEqual(['second', 'first'])
    const first = s.listSuggestions('p1')[1]
    s.dismissSuggestion('p1', first.id, NOW + 2000)
    expect(s.listSuggestions('p1').map((row) => row.title)).toEqual(['second'])
    // Dismissing something already dismissed, or something another project owns, changes nothing.
    expect(s.dismissSuggestion('p1', first.id, NOW + 3000)).toBe(false)
    expect(s.dismissSuggestion('p2', first.id, NOW + 3000)).toBe(false)
  })

  it('starts a suggestion once, answering the ask the compose pre-fills', () => {
    const s = makeStore()
    twoOpen(s)
    const [newest, older] = s.listSuggestions('p1')
    expect(s.markSuggestionStarted('p1', newest.id, NOW + 2000)).toBe(newest.ask)
    expect(s.listSuggestions('p1').map((entry) => entry.id)).toEqual([older.id])
    expect(s.markSuggestionStarted('p1', newest.id, NOW + 3000)).toBeNull()
  })

  it('expires open suggestions older than three days, idempotently', () => {
    const s = makeStore()
    seedTask(s, { source: 'look-around' })
    suggest(s, { title: 'old', now: NOW })
    suggest(s, { title: 'new', now: NOW + 2 * DAY })
    expect(s.expireSuggestions(NOW + 3 * DAY + 1)).toBe(1)
    expect(s.expireSuggestions(NOW + 3 * DAY + 2)).toBe(0)
    expect(s.listSuggestions('p1').map((row) => row.title)).toEqual(['new'])
  })

  it('keeps one row when the same key is written from two connections', () => {
    const s = makeStore()
    seedTask(s, { source: 'look-around' })
    expect(suggest(s, { title: 'racy' })).toMatchObject({ written: true })
    // The uniqueness is the index's: a second writer that slipped past the pre-check still loses.
    expect(suggest(s, { title: ' racy ' })).toEqual({ written: false, reason: 'duplicate' })
    expect(s.listSuggestions('p1')).toHaveLength(1)
  })
})

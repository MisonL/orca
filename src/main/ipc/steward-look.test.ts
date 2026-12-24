import { describe, expect, it } from 'vitest'
import { makeStore, type Store } from '../steward/ledger/store-router-fixtures.test-support'
import { getLedgerMock, handlerFor, loadHandlers } from './steward-test-support'

/**
 * The look channels (M5 §4.6/§4.7): the suggestion list and its two lifecycle writes, the per-project
 * look status, and the person's re-open. Run against the real in-memory ledger — the lifecycle rules
 * (open-only dismissal, the returned ask, the pause write) live in the store, so a mocked store
 * would prove only that a call happened.
 */
function seededStore(): Store {
  const store = makeStore()
  store.upsertProject({
    id: 'p1',
    worktreeId: 'repo::/work',
    kind: 'git',
    permissionLevel: 'standard'
  })
  store.upsertProject({
    id: 'p2',
    worktreeId: 'repo::/other',
    kind: 'git',
    permissionLevel: 'standard'
  })
  for (const id of ['p1', 'p2']) {
    store.createTask({
      id: `t-${id}`,
      projectId: id,
      goal: 'the daily read-only look',
      acceptance: '{}',
      source: 'look-around'
    })
    store.startRun({
      id: `r-${id}`,
      taskId: `t-${id}`,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w'
    })
  }
  return store
}

async function withLedger(store: Store): Promise<void> {
  getLedgerMock.mockReturnValue(store)
  await loadHandlers()
}

function isRow(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** The channel's answer, checked rather than cast: the cases read rows untyped. */
function rowsIn(value: unknown, field: 'suggestions' | 'statuses'): Record<string, unknown>[] {
  if (!isRow(value) || !(field in value) || !Array.isArray(value[field])) {
    throw new Error(`the channel did not answer a ${field} list`)
  }
  return value[field].filter(isRow)
}

function seedSuggestion(store: Store, projectId: string, title: string, now: number): void {
  const written = store.suggestForRun({
    taskId: `t-${projectId}`,
    runId: `r-${projectId}`,
    title,
    why: 'because',
    ask: `do ${title}`,
    link: null,
    now
  })
  if (!written.written) {
    throw new Error('the seed suggestion was refused')
  }
}

/** 12 dismissals across two projects need more than one run per project: the store caps a run at three. */
function seedLookRuns(store: Store, projectId: string, count: number): void {
  for (let i = 0; i < count; i++) {
    const task = `t-${projectId}-x${String(i)}`
    const run = `r-${projectId}-x${String(i)}`
    store.createTask({
      id: task,
      projectId,
      goal: 'the daily read-only look',
      acceptance: '{}',
      source: 'look-around'
    })
    store.startRun({
      id: run,
      taskId: task,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w'
    })
  }
}

function suggestOnExtraRun(
  store: Store,
  projectId: string,
  runIndex: number,
  title: string
): number {
  const written = store.suggestForRun({
    taskId: `t-${projectId}-x${String(runIndex)}`,
    runId: `r-${projectId}-x${String(runIndex)}`,
    title,
    why: 'because',
    ask: `do ${title}`,
    link: null,
    now: 1_000 + runIndex
  })
  if (!written.written) {
    throw new Error('the extra-run suggestion was refused')
  }
  return written.id
}

describe('steward:listSuggestions', () => {
  it('lists open suggestions newest first, across projects when none is named', async () => {
    const store = seededStore()
    await withLedger(store)
    seedSuggestion(store, 'p1', 'first', 1_000)
    seedSuggestion(store, 'p2', 'second', 2_000)

    const all = rowsIn(await handlerFor('steward:listSuggestions')(null, {}), 'suggestions')
    expect(all.map((row) => row.title)).toEqual(['second', 'first'])
    // The exact key set: a field added to the view is a test change on purpose.
    expect(Object.keys(all[0] ?? {}).sort()).toEqual([
      'ask',
      'createdAt',
      'id',
      'link',
      'projectId',
      'resolutionNote',
      'resolvedAt',
      'runId',
      'status',
      'title',
      'why'
    ])

    const one = rowsIn(
      await handlerFor('steward:listSuggestions')(null, { projectId: 'p1' }),
      'suggestions'
    )
    expect(one.map((row) => row.title)).toEqual(['first'])
  })

  it('answers invalid input for a malformed project filter', async () => {
    await withLedger(seededStore())
    expect(await handlerFor('steward:listSuggestions')(null, { projectId: 7 })).toEqual({
      error: { code: 'steward_invalid_input' }
    })
  })
})

describe('steward:dismissSuggestion', () => {
  it('dismisses once and refuses the second time', async () => {
    const store = seededStore()
    await withLedger(store)
    seedSuggestion(store, 'p1', 'dismiss me', 1_000)
    const id = store.listSuggestions('p1')[0]?.id ?? 0

    expect(await handlerFor('steward:dismissSuggestion')(null, { projectId: 'p1', id })).toEqual({
      ok: true
    })
    expect(await handlerFor('steward:dismissSuggestion')(null, { projectId: 'p1', id })).toEqual({
      error: { code: 'steward_suggestion_not_found' }
    })
    expect(store.listSuggestions('p1')).toEqual([])
  })

  it('stores a note beside the dismissal, readable through the dismissed list', async () => {
    const store = seededStore()
    await withLedger(store)
    seedSuggestion(store, 'p1', 'dismiss me', 1_000)
    const id = store.listSuggestions('p1')[0]?.id ?? 0

    expect(
      await handlerFor('steward:dismissSuggestion')(null, {
        projectId: 'p1',
        id,
        note: 'already shipped upstream'
      })
    ).toEqual({ ok: true })
    const rows = rowsIn(
      await handlerFor('steward:listDismissedSuggestions')(null, { projectId: 'p1' }),
      'suggestions'
    )
    expect(rows).toMatchObject([{ id, resolutionNote: 'already shipped upstream' }])
  })

  it('reads an explicit undefined note as no note at all', async () => {
    const store = seededStore()
    await withLedger(store)
    seedSuggestion(store, 'p1', 'dismiss me', 1_000)
    const id = store.listSuggestions('p1')[0]?.id ?? 0

    // structured clone keeps a `note: undefined` key; the `?:` type says that is the same as none.
    expect(
      await handlerFor('steward:dismissSuggestion')(null, { projectId: 'p1', id, note: undefined })
    ).toEqual({ ok: true })
    expect(store.listSuggestions('p1')).toEqual([])
  })

  it('answers invalid input for a note that is not a string', async () => {
    const store = seededStore()
    await withLedger(store)
    seedSuggestion(store, 'p1', 'dismiss me', 1_000)
    const id = store.listSuggestions('p1')[0]?.id ?? 0

    expect(
      await handlerFor('steward:dismissSuggestion')(null, { projectId: 'p1', id, note: 7 })
    ).toEqual({ error: { code: 'steward_invalid_input' } })
    // The shape check runs before the store: the row is untouched.
    expect(store.listSuggestions('p1')).toHaveLength(1)
  })

  it('answers invalid input — not "not found" — when the store refuses an over-long note', async () => {
    const store = seededStore()
    await withLedger(store)
    seedSuggestion(store, 'p1', 'dismiss me', 1_000)
    const id = store.listSuggestions('p1')[0]?.id ?? 0

    // Mutation: mapping note-too-long onto SUGGESTION_NOT_FOUND → the person cannot tell why the
    // card they meant to dismiss is still sitting there.
    expect(
      await handlerFor('steward:dismissSuggestion')(null, {
        projectId: 'p1',
        id,
        note: 'x'.repeat(501)
      })
    ).toEqual({ error: { code: 'steward_invalid_input' } })
    expect(store.listSuggestions('p1')).toHaveLength(1)
  })
})

describe('steward:listDismissedSuggestions', () => {
  it('lists dismissed rows newest first, open rows excluded, notes riding along', async () => {
    const store = seededStore()
    await withLedger(store)
    seedSuggestion(store, 'p1', 'older', 1_000)
    seedSuggestion(store, 'p1', 'newer', 1_001)
    const [newer, older] = store.listSuggestions('p1').map((row) => row.id)
    await handlerFor('steward:dismissSuggestion')(null, {
      projectId: 'p1',
      id: older,
      note: 'first'
    })
    await handlerFor('steward:dismissSuggestion')(null, { projectId: 'p1', id: newer })

    const rows = rowsIn(
      await handlerFor('steward:listDismissedSuggestions')(null, { projectId: 'p1' }),
      'suggestions'
    )
    expect(rows.map((row) => row.id)).toEqual([newer, older])
    expect(rows.map((row) => row.resolutionNote)).toEqual(['', 'first'])
    expect(rows.map((row) => row.status)).toEqual(['dismissed', 'dismissed'])
  })

  it('caps the merged cross-project answer at ten, newest dismissal first', async () => {
    const store = seededStore()
    await withLedger(store)
    for (const projectId of ['p1', 'p2']) {
      seedLookRuns(store, projectId, 6)
      for (let i = 0; i < 6; i++) {
        const id = suggestOnExtraRun(store, projectId, i, `${projectId}-${String(i)}`)
        await handlerFor('steward:dismissSuggestion')(null, { projectId, id })
      }
    }

    const rows = rowsIn(await handlerFor('steward:listDismissedSuggestions')(null), 'suggestions')
    expect(rows).toHaveLength(10)
    const resolved = rows.map((row) => Number(row.resolvedAt))
    expect([...resolved].toSorted((a, b) => b - a)).toEqual(resolved)
  })

  it('answers the full view fields, note included, for an open row', async () => {
    const store = seededStore()
    await withLedger(store)
    seedSuggestion(store, 'p1', 'shaped', 1_000)

    const [row] = rowsIn(
      await handlerFor('steward:listSuggestions')(null, { projectId: 'p1' }),
      'suggestions'
    )
    expect(row).toEqual({
      id: expect.any(Number),
      projectId: 'p1',
      runId: 'r-p1',
      title: 'shaped',
      why: 'because',
      ask: 'do shaped',
      link: null,
      status: 'open',
      createdAt: 1_000,
      resolvedAt: null,
      resolutionNote: ''
    })
  })
})

describe('steward:startSuggestion', () => {
  it('answers the ask once and marks the row started', async () => {
    const store = seededStore()
    await withLedger(store)
    seedSuggestion(store, 'p1', 'start me', 1_000)
    const id = store.listSuggestions('p1')[0]?.id ?? 0

    expect(await handlerFor('steward:startSuggestion')(null, { projectId: 'p1', id })).toEqual({
      goal: 'do start me'
    })
    expect(store.listSuggestions('p1')).toEqual([])
    expect(await handlerFor('steward:startSuggestion')(null, { projectId: 'p1', id })).toEqual({
      error: { code: 'steward_suggestion_not_found' }
    })
  })
})

describe('steward:lookStatus', () => {
  it('answers one row per project, paused facts included', async () => {
    const store = seededStore()
    await withLedger(store)
    store.noteLookRun('p1', 5_000)
    // Ten failures pause p1; p2 keeps its zeros.
    for (let index = 0; index < 10; index += 1) {
      store.recordLookClassification({
        projectId: 'p1',
        runId: `failure-${String(index)}`,
        now: 9_000,
        failure: true
      })
    }

    const statuses = rowsIn(await handlerFor('steward:lookStatus')(null), 'statuses')
    expect(statuses).toHaveLength(2)
    expect(statuses.find((row) => row.projectId === 'p1')).toMatchObject({
      lastLookAt: 5_000,
      failureStreak: 10,
      pausedAt: 9_000,
      pausedReason: 'consecutive-failures'
    })
    expect(statuses.find((row) => row.projectId === 'p2')).toMatchObject({
      lastLookAt: null,
      failureStreak: 0,
      pausedAt: null
    })
  })
})

describe('steward:clearLookAroundPause', () => {
  it('re-opens a paused look and answers an unknown project with its own code', async () => {
    const store = seededStore()
    await withLedger(store)
    for (let index = 0; index < 10; index += 1) {
      store.recordLookClassification({
        projectId: 'p1',
        runId: `failure-${String(index)}`,
        now: 9_000,
        failure: true
      })
    }

    expect(await handlerFor('steward:clearLookAroundPause')(null, { projectId: 'p1' })).toEqual({
      ok: true
    })
    expect(store.getLookState('p1')).toMatchObject({ pausedAt: null, failureStreak: 0 })
    expect(await handlerFor('steward:clearLookAroundPause')(null, { projectId: 'gone' })).toEqual({
      error: { code: 'steward_project_not_found' }
    })
  })
})

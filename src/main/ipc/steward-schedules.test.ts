import { describe, expect, it } from 'vitest'
import { makeStore, type Store } from '../steward/ledger/store-router-fixtures.test-support'
import {
  getLedgerMock,
  handlerFor,
  loadHandlers,
  sendToTrustedUIRendererMock
} from './steward-test-support'

/**
 * The schedule channels (M4 §5.4): the project's timers, and the one desktop-local create.
 *
 * These run against the real in-memory ledger on purpose — the create path's contract (§5.4's
 * dialect and acceptance refusals, and "the row and its first 30 days land together") lives inside
 * `createSchedule` and the store, so a mocked `insertSchedule` would prove only that a call happened.
 */
function seededStore(): Store {
  const store = makeStore()
  store.upsertProject({
    id: 'project-1',
    worktreeId: 'repo::/work/orca',
    kind: 'git',
    permissionLevel: 'standard'
  })
  return store
}

async function withLedger(store: Store): Promise<void> {
  getLedgerMock.mockReturnValue(store)
  await loadHandlers()
}

const CREATE = {
  projectId: 'project-1',
  rrule: 'FREQ=DAILY;BYHOUR=9',
  text: '把昨天的 CI 失败整理成一份清单',
  acceptance: '产出一份文件，列出每个失败作业与失败原因'
}

describe('steward:listSchedules', () => {
  it('answers the row with the exact view fields the pane reads, one project at a time', async () => {
    const store = seededStore()
    await withLedger(store)
    await handlerFor('steward:createSchedule')(null, CREATE)
    store.upsertProject({
      id: 'project-2',
      worktreeId: 'repo::/other',
      kind: 'folder',
      permissionLevel: 'restricted'
    })
    await handlerFor('steward:createSchedule')(null, { ...CREATE, projectId: 'project-2' })

    const all = (await handlerFor('steward:listSchedules')(null, {})) as {
      schedules: Record<string, unknown>[]
    }
    expect(all.schedules.map((schedule) => schedule.projectId)).toEqual(['project-1', 'project-2'])
    // The exact key set: a field added to the view is a test change on purpose.
    expect(Object.keys(all.schedules[0] ?? {}).sort()).toEqual([
      'createdAt',
      'enabled',
      'id',
      'materializedUntil',
      'nextAt',
      'parserVersion',
      'projectId',
      'rrule',
      'semanticsPinned',
      'text'
    ])
    expect(all.schedules[0]?.['text']).toBe(CREATE.text)

    // Mutation: list every project's timers regardless of `projectId` → the pane shows another
    // project's timer under this one, and the person may believe it fires here.
    const scoped = (await handlerFor('steward:listSchedules')(null, {
      projectId: 'project-1'
    })) as { schedules: Record<string, unknown>[] }
    expect(scoped.schedules).toHaveLength(1)
    expect(scoped.schedules[0]?.['projectId']).toBe('project-1')
  })

  it('refuses a blank project scope and names an unopen ledger', async () => {
    const store = seededStore()
    await withLedger(store)
    await handlerFor('steward:createSchedule')(null, CREATE)
    expect(await handlerFor('steward:listSchedules')(null, { projectId: '  ' })).toEqual({
      error: { code: 'steward_invalid_input' }
    })
    // Mutation: read the scope with `args?.projectId` → null, an array and a primitive all collapse
    // to “no scope” and a malformed request is answered with every project's timers.
    for (const malformed of [null, [], 'project-1', 7]) {
      expect(await handlerFor('steward:listSchedules')(null, malformed)).toEqual({
        error: { code: 'steward_invalid_input' }
      })
    }

    getLedgerMock.mockReturnValue(null)
    expect(await handlerFor('steward:listSchedules')(null, {})).toEqual({
      error: { code: 'steward_ledger_unavailable' }
    })
  })
})

describe('steward:createSchedule', () => {
  it('creates the timer, materialises its future, and pushes the project once', async () => {
    const store = seededStore()
    await withLedger(store)

    const result = (await handlerFor('steward:createSchedule')(null, CREATE)) as {
      ok: true
      schedule: Record<string, unknown>
    }

    expect(result.ok).toBe(true)
    const schedule = result.schedule
    expect(schedule['projectId']).toBe('project-1')
    expect(schedule['rrule']).toBe(CREATE.rrule)
    // The person's words are stored verbatim; a trimmed copy would disagree with what they see.
    expect(schedule['text']).toBe(CREATE.text)
    const written = store.getSchedule(String(schedule['id']))
    expect(written).not.toBeNull()
    // "created" and "has a future" are one instant, so the first pass already has something to take.
    expect(written?.nextAt).toBe(schedule['nextAt'])
    expect(store.listOccurrences(String(schedule['id'])).length).toBeGreaterThan(0)
    expect(sendToTrustedUIRendererMock).toHaveBeenCalledWith('steward:changed', {
      scope: 'project',
      projectId: 'project-1'
    })
  })

  it('names the two §5.4 refusals and writes nothing for either', async () => {
    const store = seededStore()
    await withLedger(store)

    // Mutation: accept unknown RRULE keys (the base parser's silent behaviour) → COUNT becomes an
    // endless daily timer and nothing says the text meant something else.
    expect(
      await handlerFor('steward:createSchedule')(null, {
        ...CREATE,
        rrule: 'FREQ=DAILY;COUNT=1'
      })
    ).toEqual({ error: { code: 'steward_schedule_unreadable' } })
    // Mutation: accept an empty acceptance → every occurrence asks a person what "done" means.
    expect(
      await handlerFor('steward:createSchedule')(null, { ...CREATE, acceptance: '   ' })
    ).toEqual({ error: { code: 'steward_schedule_no_acceptance' } })
    expect(await handlerFor('steward:createSchedule')(null, { ...CREATE, text: '' })).toEqual({
      error: { code: 'steward_schedule_no_acceptance' }
    })
    expect(store.listSchedules()).toEqual([])
    // Mutation: push before the create → a refused timer reaches the pane as a refresh.
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()
  })

  it('refuses an unknown project and a malformed request, and never writes', async () => {
    const store = seededStore()
    await withLedger(store)

    expect(
      await handlerFor('steward:createSchedule')(null, { ...CREATE, projectId: 'nope' })
    ).toEqual({ error: { code: 'steward_project_not_found' } })
    for (const malformed of [
      undefined,
      {},
      { ...CREATE, rrule: '   ' },
      { ...CREATE, text: 7 },
      { ...CREATE, acceptance: null }
    ]) {
      expect(await handlerFor('steward:createSchedule')(null, malformed)).toEqual({
        error: { code: 'steward_invalid_input' }
      })
    }
    expect(store.listSchedules()).toEqual([])
    expect(sendToTrustedUIRendererMock).not.toHaveBeenCalled()

    getLedgerMock.mockReturnValue(null)
    expect(await handlerFor('steward:createSchedule')(null, CREATE)).toEqual({
      error: { code: 'steward_ledger_unavailable' }
    })
  })
})

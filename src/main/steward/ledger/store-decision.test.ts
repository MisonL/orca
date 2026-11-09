import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedger, type LedgerStore } from './store'

// The decision marker (schema v7): "a person has looked at this". It is deliberately not a state
// change — `needs-human` is terminal, and reviving a run would put it back on the automatic recovery
// queue the human never authorised — so these tests pin the marker, the event a run's answer leaves
// behind, and the fact that a project-level event leaves none.
const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function freshLedger(): { store: LedgerStore; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'steward-decision-'))
  temporaryDirectories.push(directory)
  const path = join(directory, 'ledger.db')
  const store = openLedger(path)
  openStores.push(store)
  return { store, path }
}

function raw<T>(path: string, read: (db: SyncDatabase) => T): T {
  const db = new SyncDatabase(path)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

/** A project, its manual task, one blocked run and one launch failure. */
function seed(store: LedgerStore): { runId: string; eventId: number } {
  store.upsertProject({
    id: 'p1',
    worktreeId: 'r::/tmp/a',
    kind: 'folder',
    permissionLevel: 'standard'
  })
  store.createTask({ id: 't1', projectId: 'p1', goal: '手动会话', acceptance: '—' })
  const { run } = store.startRun({
    id: 'run-1',
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/tmp/a',
    environmentId: '/tmp/a'
  })
  store.finishRun(run.id, 'needs-human', 500, {
    kind: 'failed',
    payload: '{"reason":"no-liveness"}',
    at: 500
  })
  store.appendProjectEvent('p1', 'launch-failed', '{"reason":"spawn failed"}', 600)
  const [event] = store.listProjectEvents('p1')
  return { runId: run.id, eventId: event.id }
}

function runEvents(path: string, runId: string): { kind: string; payload: string; at: number }[] {
  return raw(path, (db) =>
    db
      .prepare('SELECT kind, payload, at FROM steward_events WHERE runId = ? ORDER BY id ASC')
      .all(runId)
      .map((row) => ({
        kind: String(row.kind),
        payload: String(row.payload),
        at: Number(row.at)
      }))
  )
}

function projectEventCount(path: string): number {
  return raw(path, (db) =>
    Number(db.prepare('SELECT count(*) AS c FROM steward_project_events').get()?.c)
  )
}

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed by the test
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('the handled projection', () => {
  it('reads a fresh run and project event as unhandled', () => {
    const { store } = freshLedger()
    const { runId, eventId } = seed(store)

    expect(store.getRun(runId)?.handled).toBe(false)
    expect(store.listRuns().map((run) => run.handled)).toEqual([false])
    expect(store.listProjectEvents('p1')).toMatchObject([{ id: eventId, handled: false }])
  })
})

describe('getProjectEvent', () => {
  it('reads one project-level event by id, and nothing for an id it does not hold', () => {
    const { store } = freshLedger()
    const { eventId } = seed(store)
    store.addProjectNote('p1', 'a note', 700)

    expect(store.getProjectEvent(eventId)).toEqual({
      id: eventId,
      projectId: 'p1',
      kind: 'launch-failed',
      payload: '{"reason":"spawn failed"}',
      at: 600,
      handled: false,
      runId: null,
      taskId: null,
      dedupeKey: null
    })
    expect(store.getProjectEvent(eventId + 1)).toMatchObject({ kind: 'note', handled: false })
    expect(store.getProjectEvent(9999)).toBeNull()
  })
})

describe('setRunHandled', () => {
  it('marks a blocked run handled, records an acknowledge event and leaves the state alone', () => {
    const { store, path } = freshLedger()
    const { runId } = seed(store)

    store.setRunHandled(runId, true, 1000)

    expect(store.getRun(runId)?.handled).toBe(true)
    // "I have seen this" is not "run it again": needs-human is terminal and stays terminal.
    expect(store.getRun(runId)?.state).toBe('needs-human')
    expect(store.getRun(runId)?.endedAt).toBe(500)
    expect(runEvents(path, runId)).toEqual([
      { kind: 'failed', payload: '{"reason":"no-liveness"}', at: 500 },
      { kind: 'human-action', payload: '{"action":"acknowledge"}', at: 1000 }
    ])
  })

  it('records a resume event when the acknowledgement is taken back', () => {
    const { store, path } = freshLedger()
    const { runId } = seed(store)
    store.setRunHandled(runId, true, 1000)

    store.setRunHandled(runId, false, 2000)

    expect(store.getRun(runId)?.handled).toBe(false)
    expect(runEvents(path, runId).map((event) => [event.kind, event.payload, event.at])).toEqual([
      ['failed', '{"reason":"no-liveness"}', 500],
      ['human-action', '{"action":"acknowledge"}', 1000],
      ['human-action', '{"action":"resume"}', 2000]
    ])
  })

  it('writes nothing when the marker already holds the asked-for value', () => {
    const { store, path } = freshLedger()
    const { runId } = seed(store)

    store.setRunHandled(runId, true, 1000)
    store.setRunHandled(runId, true, 1500)
    store.setRunHandled(runId, true, 1600)

    // One answered question, one event: a double click must not fill the history with citations.
    expect(runEvents(path, runId).filter((event) => event.kind === 'human-action')).toEqual([
      { kind: 'human-action', payload: '{"action":"acknowledge"}', at: 1000 }
    ])
    expect(
      raw(path, (db) =>
        Number(db.prepare('SELECT handledAt FROM steward_runs WHERE id = ?').get(runId)?.handledAt)
      )
    ).toBe(1000)
  })

  it('marks a run the ledger has, and each step of confirm → undo → confirm leaves one event', () => {
    const { store, path } = freshLedger()
    const { runId } = seed(store)

    store.setRunHandled(runId, true, 1000)
    store.setRunHandled(runId, false, 2000)
    store.setRunHandled(runId, true, 3000)

    expect(store.getRun(runId)?.handled).toBe(true)
    expect(
      runEvents(path, runId)
        .filter((event) => event.kind === 'human-action')
        .map((event) => event.payload)
    ).toEqual(['{"action":"acknowledge"}', '{"action":"resume"}', '{"action":"acknowledge"}'])
    expect(
      raw(path, (db) =>
        Number(db.prepare('SELECT handledAt FROM steward_runs WHERE id = ?').get(runId)?.handledAt)
      )
    ).toBe(3000)
  })

  it('clears the marker column when the acknowledgement is taken back', () => {
    const { store, path } = freshLedger()
    const { runId } = seed(store)
    store.setRunHandled(runId, true, 1000)

    store.setRunHandled(runId, false, 2000)

    expect(
      raw(path, (db) => db.prepare('SELECT handledAt FROM steward_runs WHERE id = ?').get(runId))
        ?.handledAt
    ).toBeNull()
  })

  it('refuses a run the ledger does not have, without writing an event', () => {
    const { store, path } = freshLedger()
    seed(store)

    expect(() => store.setRunHandled('missing-run', true, 1000)).toThrow(/run missing-run/)
    expect(runEvents(path, 'missing-run')).toEqual([])
  })
})

describe('setProjectEventHandled', () => {
  it('marks the event handled and writes no new event', () => {
    const { store, path } = freshLedger()
    const { eventId } = seed(store)
    const before = projectEventCount(path)

    store.setProjectEventHandled(eventId, true, 1000)

    // R6: the three project-event payloads are non-sensitive by construction precisely because
    // answering one adds no fourth shape to the log.
    expect(projectEventCount(path)).toBe(before)
    expect(store.listProjectEvents('p1')).toMatchObject([{ id: eventId, handled: true }])
    expect(
      raw(path, (db) =>
        db.prepare('SELECT handledAt FROM steward_project_events WHERE id = ?').get(eventId)
      )?.handledAt
    ).toBe(1000)
  })

  it('takes the marker back without adding an event', () => {
    const { store, path } = freshLedger()
    const { eventId } = seed(store)
    const before = projectEventCount(path)
    store.setProjectEventHandled(eventId, true, 1000)

    store.setProjectEventHandled(eventId, false, 2000)

    expect(projectEventCount(path)).toBe(before)
    expect(store.listProjectEvents('p1')).toMatchObject([{ id: eventId, handled: false }])
    expect(
      raw(path, (db) =>
        db.prepare('SELECT handledAt FROM steward_project_events WHERE id = ?').get(eventId)
      )?.handledAt
    ).toBeNull()
  })

  it('writes nothing when the marker already holds the asked-for value', () => {
    const { store, path } = freshLedger()
    const { eventId } = seed(store)

    store.setProjectEventHandled(eventId, true, 1000)
    store.setProjectEventHandled(eventId, true, 1500)

    expect(
      raw(path, (db) =>
        db.prepare('SELECT handledAt FROM steward_project_events WHERE id = ?').get(eventId)
      )?.handledAt
    ).toBe(1000)
    expect(projectEventCount(path)).toBe(1)
  })

  it('marks only the event it was given', () => {
    const { store } = freshLedger()
    const { eventId } = seed(store)
    store.addProjectNote('p1', 'another event', 700)

    store.setProjectEventHandled(eventId, true, 1000)

    // Oldest first: the seeded launch failure, then the note the marker was never applied to.
    expect(
      store.listProjectEvents('p1').map((event) => [event.id, event.kind, event.handled])
    ).toEqual([
      [eventId, 'launch-failed', true],
      [eventId + 1, 'note', false]
    ])
  })

  it('refuses an event id the ledger does not have, without writing', () => {
    const { store, path } = freshLedger()
    seed(store)

    expect(() => store.setProjectEventHandled(9999, true, 1000)).toThrow(/event 9999/)
    expect(projectEventCount(path)).toBe(1)
  })
})

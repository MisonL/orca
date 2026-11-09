import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedger, type LedgerStore } from './store'

// The project half of the ledger API: the project list, permission changes and the project-level
// event log (schema v6). Every helper here is test-local and talks to the store's public surface
// only; the one raw write exists to plant a row no write method can produce.
const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function freshLedger(): { store: LedgerStore; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'steward-project-'))
  temporaryDirectories.push(directory)
  const path = join(directory, 'ledger.db')
  const store = openLedger(path)
  openStores.push(store)
  return { store, path }
}

function seedProjects(store: LedgerStore): void {
  store.upsertProject({
    id: 'p1',
    worktreeId: 'r::/tmp/a',
    kind: 'folder',
    permissionLevel: 'standard'
  })
  store.upsertProject({
    id: 'p2',
    worktreeId: 'r::/tmp/b',
    kind: 'git',
    permissionLevel: 'restricted'
  })
}

/** Plant a row through a second connection: the only way to produce a shape no write method allows. */
function seedProjectEventRow(path: string, kind: string): void {
  const db = new SyncDatabase(path)
  try {
    db.prepare(
      'INSERT INTO steward_project_events (projectId, kind, payload, at) VALUES (?, ?, ?, ?)'
    ).run('p1', kind, '{}', 1000)
  } finally {
    db.close()
  }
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

describe('listProjects', () => {
  it('lists every project, oldest first', () => {
    const { store } = freshLedger()
    seedProjects(store)

    expect(store.listProjects().map((project) => project.id)).toEqual(['p1', 'p2'])
    expect(store.listProjects()[0]).toMatchObject({
      id: 'p1',
      worktreeId: 'r::/tmp/a',
      kind: 'folder',
      permissionLevel: 'standard'
    })
  })

  it('is empty for a fresh ledger', () => {
    expect(freshLedger().store.listProjects()).toEqual([])
  })
})

describe('setProjectPermission', () => {
  it('changes the level and records the change in the same write', () => {
    const { store } = freshLedger()
    seedProjects(store)

    store.setProjectPermission('p1', 'full', 1000)

    expect(store.getProject('p1')?.permissionLevel).toBe('full')
    const events = store.listProjectEvents('p1')
    expect(events).toMatchObject([
      {
        projectId: 'p1',
        kind: 'permission-changed',
        payload: expect.stringContaining('"from":"standard"'),
        at: 1000
      }
    ])
    // §6.7 pins the payload shape: the actor is the user, which the detail shows as the source.
    expect(JSON.parse(events[0].payload)).toEqual({
      from: 'standard',
      to: 'full',
      actor: 'user'
    })
  })

  it('does nothing when the level is already the one asked for', () => {
    const { store } = freshLedger()
    seedProjects(store)

    store.setProjectPermission('p1', 'full', 1000)
    store.setProjectPermission('p1', 'full', 1500)

    const events = store.listProjectEvents('p1')
    expect(events).toHaveLength(1)
    expect(events[0].at).toBe(1000)
    expect(store.getProject('p1')?.permissionLevel).toBe('full')
  })

  it('throws for a project the ledger does not have', () => {
    expect(() => freshLedger().store.setProjectPermission('missing', 'full')).toThrow(
      /project missing/
    )
  })
})

describe('project events', () => {
  it('stores a note with its text as the payload', () => {
    const { store } = freshLedger()
    seedProjects(store)

    store.addProjectNote('p1', '先别动这个仓库', 2000)

    const events = store.listProjectEvents('p1')
    expect(events).toMatchObject([{ projectId: 'p1', kind: 'note', at: 2000 }])
    expect(JSON.parse(events[0].payload)).toEqual({ text: '先别动这个仓库' })
  })

  it('stores a caller-supplied payload verbatim', () => {
    const { store } = freshLedger()
    seedProjects(store)
    const payload = '{"reason":"agent_session_exited_during_start"}'

    store.appendProjectEvent('p1', 'launch-failed', payload, 3000)

    expect(store.listProjectEvents('p1')).toMatchObject([
      { kind: 'launch-failed', payload, at: 3000 }
    ])
  })

  it('keeps each project’s events to itself', () => {
    const { store } = freshLedger()
    seedProjects(store)

    store.addProjectNote('p1', 'only p1', 1000)

    expect(store.listProjectEvents('p1')).toHaveLength(1)
    expect(store.listProjectEvents('p2')).toEqual([])
  })

  it('returns only the most recent events, still oldest first', () => {
    const { store } = freshLedger()
    seedProjects(store)
    store.addProjectNote('p1', 'first', 1000)
    store.addProjectNote('p1', 'second', 2000)
    store.addProjectNote('p1', 'third', 3000)

    expect(store.listProjectEvents('p1', 2).map((event) => event.at)).toEqual([2000, 3000])
    expect(store.listProjectEvents('p1').map((event) => event.at)).toEqual([1000, 2000, 3000])
  })

  it('stamps an event the caller left undated with the current time', () => {
    const { store } = freshLedger()
    seedProjects(store)
    const before = Date.now()

    store.appendProjectEvent('p1', 'note', '{}')

    const [event] = store.listProjectEvents('p1')
    expect(event.at).toBeGreaterThanOrEqual(before)
    expect(event.at).toBeLessThanOrEqual(Date.now())
  })

  it('reports an event kind this build cannot represent', () => {
    const { store, path } = freshLedger()
    seedProjects(store)
    // A row another build wrote: readable shape, unknown kind. It must be reported, not coerced.
    seedProjectEventRow(path, 'mystery')

    expect(() => store.listProjectEvents('p1')).toThrow(/steward_ledger_unreadable/)
  })
})

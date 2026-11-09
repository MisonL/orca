import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedger, type LedgerStore } from './store'

// Run-state transitions and session-ownership dedupe. Split from store-write.test.ts so each file
// stays inside the max-lines budget rather than growing one file past it.
const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-state-'))
  temporaryDirectories.push(directory)
  return directory
}

function freshLedger(): { store: LedgerStore; path: string } {
  const path = join(temporaryDirectory(), 'ledger.db')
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

function seedTask(store: LedgerStore): string {
  const project = store.upsertProject({
    id: 'p1',
    worktreeId: 'r::/tmp/a',
    kind: 'folder',
    permissionLevel: 'restricted'
  })
  return store.createTask({
    id: 't1',
    projectId: project.id,
    goal: '写一份报告',
    acceptance: '含结论与证据'
  }).id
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

describe('run state transitions', () => {
  it('bindProviderSession archives the current run when a recovering run already owns the tuple', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const owner = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: 'sess-1',
      launchCommand: 'claude --dangerously-skip-permissions',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    // The owner is mid-recovery, not running: it still owns the session.
    store.setRunState(owner.run.id, 'recovering')
    const duplicate = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.bindProviderSession(duplicate.run.id, 'sess-1')

    expect(store.listOpenRuns().map((run) => run.id)).toEqual([owner.run.id])
    expect(store.listOpenRuns()[0].state).toBe('recovering')
    const archived = raw(path, (db) =>
      db.prepare('SELECT state FROM steward_runs WHERE id = ?').get(duplicate.run.id)
    )
    expect(archived?.state).toBe('archived')
    const events = raw(path, (db) =>
      db.prepare('SELECT kind, payload FROM steward_events WHERE runId = ?').all(duplicate.run.id)
    )
    expect(events.map((event) => String(event.kind))).toEqual(['archived'])
    expect(String(events[0].payload)).toContain(owner.run.id)
  })

  it('startRun dedupes onto a recovering run that already owns the session', () => {
    const { store } = freshLedger()
    const taskId = seedTask(store)
    const input = {
      taskId,
      agent: 'claude' as const,
      providerSessionId: 'sess-1',
      launchCommand: 'claude --dangerously-skip-permissions',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    }
    const a = store.startRun(input)
    store.setRunState(a.run.id, 'recovering')
    const b = store.startRun(input)
    expect(b.created).toBe(false)
    expect(b.run.id).toBe(a.run.id)
    expect(store.listOpenRuns()).toHaveLength(1)
  })

  it('setRunState moves a run into an in-progress state and writes the matching event', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.setRunState(run.id, 'recovering')
    expect(store.listOpenRuns()[0].state).toBe('recovering')

    const events = raw(path, (db) =>
      db.prepare('SELECT kind, payload FROM steward_events WHERE runId = ? ORDER BY id').all(run.id)
    )
    expect(events.map((event) => String(event.kind))).toEqual(['recovery'])
    expect(JSON.parse(String(events[0].payload))).toMatchObject({ state: 'recovering' })
    // A state change never stamps endedAt: the run is still open.
    const row = raw(path, (db) =>
      db.prepare('SELECT endedAt FROM steward_runs WHERE id = ?').get(run.id)
    )
    expect(row?.endedAt).toBeNull()
  })

  it('setRunState refuses an unknown run id and leaves no event behind', () => {
    const { store, path } = freshLedger()
    expect(() => store.setRunState('missing-run', 'recovering')).toThrow(/missing-run/)
    const eventCount = raw(path, (db) =>
      Number(db.prepare('SELECT count(*) AS count FROM steward_events').get()?.count)
    )
    expect(eventCount).toBe(0)
  })

  it('claimRun takes a run once and refuses every later claim', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })

    expect(store.claimRun(run.id, 'attempt-1')).toBe(true)
    expect(store.claimRun(run.id, 'attempt-2')).toBe(false)
    // A second store on the same file sees the same claim: ownership is in the ledger, not in memory.
    const other = openLedger(path)
    openStores.push(other)
    expect(other.claimRun(run.id, 'attempt-3')).toBe(false)

    const events = raw(path, (db) =>
      db
        .prepare("SELECT payload FROM steward_events WHERE runId = ? AND kind = 'recovery'")
        .all(run.id)
        .map((row) => JSON.parse(String(row.payload)))
    )
    expect(events).toEqual([{ reason: 'recovery-claimed', attemptId: 'attempt-1' }])
    expect(
      raw(path, (db) => db.prepare('SELECT state FROM steward_runs WHERE id = ?').get(run.id))
        ?.state
    ).toBe('recovering')
  })

  it('claimRun refuses a terminal run and leaves its state alone', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.finishRun(run.id, 'needs-human', 7)

    expect(store.claimRun(run.id, 'attempt-1')).toBe(false)
    expect(store.claimRun('missing-run', 'attempt-2')).toBe(false)
    const row = raw(path, (db) =>
      db.prepare('SELECT state, endedAt FROM steward_runs WHERE id = ?').get(run.id)
    )
    expect(row?.state).toBe('needs-human')
    expect(Number(row?.endedAt)).toBe(7)
  })

  it('setRunState records the attempt id in the state-change event', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.setRunState(run.id, 'recovering', 'attempt-9')
    const payloads = raw(path, (db) =>
      db
        .prepare('SELECT payload FROM steward_events WHERE runId = ?')
        .all(run.id)
        .map((row) => JSON.parse(String(row.payload)))
    )
    expect(payloads).toEqual([
      { reason: 'state-change', state: 'recovering', from: 'running', attemptId: 'attempt-9' }
    ])
  })

  it('setRunState can move a launching run into recovering', () => {
    const { store } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.setRunState(run.id, 'launching')
    store.setRunState(run.id, 'recovering')
    expect(store.listOpenRuns()[0].state).toBe('recovering')
  })

  it('setRunState refuses to revive a terminal run', () => {
    const { store, path } = freshLedger()
    const taskId = seedTask(store)
    const { run } = store.startRun({
      taskId,
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/tmp/a',
      environmentId: '/tmp/a'
    })
    store.finishRun(run.id, 'needs-human', 4242)
    expect(() => store.setRunState(run.id, 'recovering')).toThrow(/needs-human/)
    const row = raw(path, (db) =>
      db.prepare('SELECT state, endedAt FROM steward_runs WHERE id = ?').get(run.id)
    )
    expect(row?.state).toBe('needs-human')
    expect(Number(row?.endedAt)).toBe(4242)
    expect(store.listOpenRuns()).toEqual([])
  })
})

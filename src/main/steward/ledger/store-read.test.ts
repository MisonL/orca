import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedger, type LedgerStore } from './store'
import type { StewardRun } from './types'

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function temporaryLedgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-ledger-read-'))
  temporaryDirectories.push(directory)
  return join(directory, 'ledger.db')
}

function open(path: string): LedgerStore {
  const store = openLedger(path)
  openStores.push(store)
  return store
}

/** A ledger with one project and one task, plus the run ids the caller asked for. */
function seed(path: string, runs: { id: string; state?: StewardRun['state'] }[]): LedgerStore {
  const store = open(path)
  store.upsertProject({
    id: 'project-1',
    worktreeId: 'repo::/repo',
    kind: 'git',
    permissionLevel: 'standard'
  })
  store.createTask({ id: 'task-1', projectId: 'project-1', goal: 'ship it', acceptance: 'tests' })
  for (const { id, state = 'running' } of runs) {
    store.startRun({
      id,
      taskId: 'task-1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude --model opus',
      agentArgs: '--model opus',
      cwd: '/repo',
      environmentId: '/repo',
      ptyId: `pty-${id}`,
      worktreeId: 'repo::/repo'
    })
    if (state === 'needs-human' || state === 'finished') {
      store.finishRun(id, state, Date.now() + 1000)
    } else if (state === 'recovering' || state === 'launching') {
      store.setRunState(id, state)
    }
  }
  return store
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

describe('listRuns', () => {
  it('lists every run with the project its task belongs to', () => {
    const store = seed(temporaryLedgerPath(), [
      { id: 'run-open', state: 'running' },
      { id: 'run-human', state: 'needs-human' }
    ])

    const runs = store.listRuns()

    expect(runs.map((run) => run.id).sort()).toEqual(['run-human', 'run-open'])
    expect(runs.every((run) => run.projectId === 'project-1')).toBe(true)
    expect(runs.every((run) => run.taskId === 'task-1')).toBe(true)
    expect(runs.find((run) => run.id === 'run-human')?.state).toBe('needs-human')
  })

  it('narrows to in-flight runs with onlyOpen, matching listOpenRuns', () => {
    const store = seed(temporaryLedgerPath(), [
      { id: 'run-open', state: 'running' },
      { id: 'run-human', state: 'needs-human' }
    ])

    expect(store.listRuns({ onlyOpen: true }).map((run) => run.id)).toEqual(['run-open'])
    expect(store.listRuns({ onlyOpen: true }).map((run) => run.id)).toEqual(
      store.listOpenRuns().map((run) => run.id)
    )
  })

  it('puts the run the ledger touched last first', () => {
    const store = seed(temporaryLedgerPath(), [
      { id: 'run-first', state: 'running' },
      { id: 'run-second', state: 'running' }
    ])
    // A recovery event is the newest thing the ledger knows about the older run.
    store.appendEvent({
      runId: 'run-first',
      kind: 'recovery',
      payload: '{}',
      at: Date.now() + 5000
    })

    expect(store.listRuns().map((run) => run.id)).toEqual(['run-first', 'run-second'])
  })

  it('reports the ledger timestamp as updatedAt, never the row order', () => {
    const store = seed(temporaryLedgerPath(), [{ id: 'run-1', state: 'finished' }])
    const [run] = store.listRuns()
    const finished = run.endedAt ?? 0

    expect(run.updatedAt).toBe(finished)
    expect(run.updatedAt).toBeGreaterThanOrEqual(run.startedAt)
  })

  it('applies a limit to the most recently touched runs', () => {
    const store = seed(temporaryLedgerPath(), [
      { id: 'run-old', state: 'running' },
      { id: 'run-new', state: 'running' }
    ])
    store.appendEvent({ runId: 'run-new', kind: 'report', payload: '{}', at: Date.now() + 5000 })

    expect(store.listRuns({ limit: 1 }).map((run) => run.id)).toEqual(['run-new'])
  })

  it('returns nothing for a store with no runs', () => {
    const store = open(temporaryLedgerPath())
    expect(store.listRuns()).toEqual([])
    expect(store.listRuns({ onlyOpen: true })).toEqual([])
  })
})

describe('getRun', () => {
  it('returns one run with its project, or null when the ledger has no such run', () => {
    const store = seed(temporaryLedgerPath(), [{ id: 'run-1', state: 'recovering' }])

    expect(store.getRun('run-1')).toMatchObject({
      id: 'run-1',
      state: 'recovering',
      projectId: 'project-1',
      ptyId: 'pty-run-1'
    })
    expect(store.getRun('run-missing')).toBeNull()
  })

  it('throws after close, like the other reads', () => {
    const store = seed(temporaryLedgerPath(), [{ id: 'run-1', state: 'running' }])
    store.close()

    expect(() => store.getRun('run-1')).toThrow(/steward_ledger_closed/)
  })
})

describe('listEvents', () => {
  it('returns a run events oldest first and ignores other runs', () => {
    const store = seed(temporaryLedgerPath(), [
      { id: 'run-1', state: 'running' },
      { id: 'run-2', state: 'running' }
    ])
    store.appendEvent({ runId: 'run-1', kind: 'started', payload: '{"n":1}', at: 10 })
    store.appendEvent({ runId: 'run-2', kind: 'started', payload: '{"n":9}', at: 20 })
    store.appendEvent({ runId: 'run-1', kind: 'report', payload: '{"n":2}', at: 30 })

    expect(store.listEvents('run-1').map((event) => event.payload)).toEqual(['{"n":1}', '{"n":2}'])
  })

  it('keeps the most recent events when a limit is given, still oldest first', () => {
    const store = seed(temporaryLedgerPath(), [{ id: 'run-1', state: 'running' }])
    for (const at of [1, 2, 3]) {
      store.appendEvent({ runId: 'run-1', kind: 'report', payload: `{"n":${at}}`, at })
    }

    expect(store.listEvents('run-1', 2).map((event) => event.at)).toEqual([2, 3])
  })

  it('reports no events for a run that recorded none', () => {
    const store = seed(temporaryLedgerPath(), [{ id: 'run-1', state: 'running' }])

    expect(store.listEvents('run-1')).toEqual([])
  })

  it('answers whether a kind ever occurred without reading the run history', () => {
    const store = seed(temporaryLedgerPath(), [
      { id: 'run-1', state: 'running' },
      { id: 'run-2', state: 'running' }
    ])
    store.appendEvent({ runId: 'run-1', kind: 'prompt', payload: '{}', at: 10 })

    expect(store.hasRunEvent('run-1', 'report')).toBe(false)
    store.appendEvent({ runId: 'run-1', kind: 'report', payload: '{}', at: 20 })
    expect(store.hasRunEvent('run-1', 'report')).toBe(true)
    // The answer is about one run: another run's report is not this run's.
    expect(store.hasRunEvent('run-2', 'report')).toBe(false)
  })

  it('refuses an event kind this build cannot represent', () => {
    const path = temporaryLedgerPath()
    const store = seed(path, [{ id: 'run-1', state: 'running' }])
    const raw = new SyncDatabase(path)
    try {
      raw
        .prepare('INSERT INTO steward_events (runId, kind, payload, at) VALUES (?, ?, ?, ?)')
        .run('run-1', 'invented-kind', '{}', 1)
    } finally {
      raw.close()
    }

    expect(() => store.listEvents('run-1')).toThrow(/steward_ledger_unreadable/)
  })
})

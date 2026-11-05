import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getAppEnvironment } from '../../../shared/app-environment'
import SyncDatabase from '../../sqlite/sync-database'
import { LEDGER_SCHEMA_VERSION, LEDGER_TABLES } from './schema'
import { defaultLedgerPath, openLedger } from './store'
import type { StewardRun } from './types'

const RUN_COLUMNS =
  'id, taskId, agent, providerSessionId, launchCommand, cwd, environmentId, state, startedAt, endedAt'

const temporaryDirectories: string[] = []
const openStores: { close(): void }[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-ledger-'))
  temporaryDirectories.push(directory)
  return directory
}

function temporaryLedgerPath(): string {
  return join(temporaryDirectory(), 'ledger.db')
}

function open(path: string) {
  const store = openLedger(path)
  openStores.push(store)
  return store
}

function run(overrides: Partial<StewardRun> & Pick<StewardRun, 'id' | 'startedAt'>): StewardRun {
  return {
    taskId: 'task-1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude --dangerously-skip-permissions',
    cwd: '/repo',
    environmentId: '/repo',
    state: 'running',
    endedAt: null,
    ...overrides
  }
}

/** Task 3 owns the write API; seed rows through a second connection on the same file. */
function seedRuns(path: string, runs: StewardRun[]): void {
  const db = new SyncDatabase(path)
  try {
    const insert = db.prepare(
      `INSERT INTO steward_runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const row of runs) {
      insert.run(
        row.id,
        row.taskId,
        row.agent,
        row.providerSessionId,
        row.launchCommand,
        row.cwd,
        row.environmentId,
        row.state,
        row.startedAt,
        row.endedAt
      )
    }
  } finally {
    db.close()
  }
}

function ledgerTableNames(path: string): string[] {
  const db = new SyncDatabase(path)
  try {
    return (
      db
        // sqlite_sequence backs AUTOINCREMENT on steward_events; it is SQLite's, not the ledger's.
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        .all()
        .map((row) => String(row.name))
    )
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

describe('openLedger', () => {
  it('creates the schema on a fresh file and reports its version', () => {
    const store = open(temporaryLedgerPath())
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    expect(store.listOpenRuns()).toEqual([])
  })

  it('creates all four ledger tables', () => {
    const path = temporaryLedgerPath()
    const store = open(path)
    store.close()
    expect(ledgerTableNames(path)).toEqual([...LEDGER_TABLES].sort())
  })

  it('treats a zero-byte file as a fresh ledger', () => {
    const path = temporaryLedgerPath()
    writeFileSync(path, '')
    const store = open(path)
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
  })

  it('refuses to open a file that is not a ledger database and leaves it untouched', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'ledger.db')
    const contents = 'not a database'
    writeFileSync(path, contents)

    expect(() => openLedger(path)).toThrow(/steward_ledger_unreadable/)
    expect(readFileSync(path).toString()).toBe(contents)
    expect(readdirSync(directory)).toEqual(['ledger.db'])
  })

  it('refuses a valid SQLite database that is not a steward ledger and leaves it untouched', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'ledger.db')
    const foreign = new SyncDatabase(path)
    foreign.exec('CREATE TABLE hello (x INTEGER)')
    foreign.close()
    const before = readFileSync(path)

    expect(() => openLedger(path)).toThrow(/steward_ledger_unreadable/)
    expect(Buffer.compare(readFileSync(path), before)).toBe(0)
  })

  it('refuses a ledger stamped with a newer schema version', () => {
    const path = temporaryLedgerPath()
    open(path).close()
    const newer = new SyncDatabase(path)
    newer.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION + 1}`)
    newer.close()

    expect(() => openLedger(path)).toThrow(/steward_ledger_unreadable/)
  })

  it('supports an in-memory ledger', () => {
    const store = open(':memory:')
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    expect(store.listOpenRuns()).toEqual([])
  })
})

describe('listOpenRuns', () => {
  it('returns only non-terminal runs, oldest started first', () => {
    const path = temporaryLedgerPath()
    open(path).close()
    seedRuns(path, [
      run({ id: 'finished-late', startedAt: 900, state: 'finished', endedAt: 950 }),
      run({ id: 'running-late', startedAt: 300 }),
      run({ id: 'failed-early', startedAt: 100, state: 'failed', endedAt: 150 }),
      run({ id: 'human-middle', startedAt: 200, state: 'needs-human' }),
      run({ id: 'running-early', startedAt: 50 })
    ])

    const store = open(path)
    expect(store.listOpenRuns().map((openRun) => openRun.id)).toEqual([
      'running-early',
      'human-middle',
      'running-late'
    ])
  })

  it('reads back every field of a seeded run', () => {
    const path = temporaryLedgerPath()
    open(path).close()
    const seeded = run({
      id: 'run-1',
      startedAt: 42,
      taskId: 'task-7',
      providerSessionId: 'session-9',
      launchCommand: 'claude --model opus --effort high',
      cwd: '/repo/work',
      environmentId: 'worktree:/repo/work'
    })
    seedRuns(path, [seeded])

    expect(open(path).listOpenRuns()).toEqual([seeded])
  })
})

describe('defaultLedgerPath', () => {
  it('places the ledger under the given base directory', () => {
    const base = temporaryDirectory()
    expect(defaultLedgerPath(base)).toBe(join(base, 'steward-ledger.db'))
  })

  it('defaults to the Orca user data directory', () => {
    const path = defaultLedgerPath()
    expect(dirname(path)).toBe(getAppEnvironment().getPath('userData'))
    expect(path).toBe(join(getAppEnvironment().getPath('userData'), 'steward-ledger.db'))
  })
})

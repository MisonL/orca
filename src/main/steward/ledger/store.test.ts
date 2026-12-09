import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getAppEnvironment } from '../../../shared/app-environment'
import SyncDatabase from '../../sqlite/sync-database'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { defaultLedgerPath, openLedger } from './store'
import type { StewardRun } from './types'

// Spelled out literally rather than imported from the implementation: a constant renamed together
// with its DDL would otherwise keep these tests green.
const LEDGER_TABLE_NAMES = [
  'steward_budget_reservations',
  'steward_control_audit',
  'steward_control_state',
  'steward_cursor',
  'steward_decisions',
  'steward_events',
  'steward_im_replies',
  'steward_lease',
  'steward_look_state',
  'steward_origin_claims',
  'steward_project_events',
  'steward_projects',
  'steward_remote_refs',
  'steward_router_overrides',
  'steward_run_costs',
  'steward_run_outcomes',
  'steward_runs',
  'steward_schedule_occurrences',
  'steward_schedules',
  'steward_suggestions',
  'steward_tasks',
  'steward_triggers'
]
const RUN_COLUMN_NAMES = [
  'id',
  'taskId',
  'agent',
  'agent_command',
  'providerSessionId',
  'launchCommand',
  'cwd',
  'environmentId',
  'agent_args',
  'agent_env',
  'state',
  'startedAt',
  'endedAt',
  'pty_id',
  'worktree_id'
]
const RUN_COLUMNS = RUN_COLUMN_NAMES.join(', ')
/** v7 adds the decision marker and v8 two attempt columns to the run table; the seeding INSERT keeps the 15 writable ones. */
const V8_RUN_COLUMN_NAMES = [...RUN_COLUMN_NAMES, 'handledAt', 'attemptOf', 'baseSha', 'updatedAt']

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
    agentCommand: '/opt/claude/bin/claude',
    providerSessionId: null,
    launchCommand: 'claude --dangerously-skip-permissions',
    agentArgs: '--dangerously-skip-permissions',
    agentEnv: {},
    cwd: '/repo',
    environmentId: '/repo',
    state: 'running',
    endedAt: null,
    ptyId: '',
    worktreeId: '',
    attemptOf: null,
    baseSha: null,
    ...overrides
  }
}

/** Task 3 owns the write API; seed rows through a second connection on the same file. */
function seedRuns(path: string, runs: StewardRun[]): void {
  const db = new SyncDatabase(path)
  try {
    const insert = db.prepare(
      `INSERT INTO steward_runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const row of runs) {
      insert.run(
        row.id,
        row.taskId,
        row.agent,
        row.agentCommand,
        row.providerSessionId,
        row.launchCommand,
        row.cwd,
        row.environmentId,
        row.agentArgs,
        JSON.stringify(row.agentEnv),
        row.state,
        row.startedAt,
        row.endedAt,
        row.ptyId,
        row.worktreeId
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

function ledgerColumnNames(path: string, table: string): string[] {
  const db = new SyncDatabase(path)
  try {
    return db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => String(row.name))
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

  it('creates all eight ledger tables and the run columns recovery depends on', () => {
    const path = temporaryLedgerPath()
    const store = open(path)
    store.close()
    expect(ledgerTableNames(path)).toEqual(LEDGER_TABLE_NAMES)
    expect(ledgerColumnNames(path, 'steward_runs')).toEqual(V8_RUN_COLUMN_NAMES)
  })

  it('opens a rollback-journal ledger another connection is writing instead of reporting it unreadable', () => {
    const path = temporaryLedgerPath()
    open(path).close()
    const other = new SyncDatabase(path)
    // Back to a rollback journal: the switch to WAL then needs an exclusive lock, and SQLite answers
    // SQLITE_BUSY immediately instead of honouring busy_timeout — a concurrent migration holds it.
    other.pragma('journal_mode = DELETE')
    other.exec('BEGIN IMMEDIATE')
    // A spy that still prints, restored before the other connection is released.
    const warn = vi.spyOn(console, 'warn')
    try {
      const store = open(path)
      expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
      expect(store.listRuns()).toEqual([])
      // The degraded mode is observable: one line naming the file, not silence.
      expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringContaining(`[steward] ledger at ${path} is busy`)
      )
    } finally {
      warn.mockRestore()
      other.exec('ROLLBACK')
      other.close()
    }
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
  it('returns launching, running and recovering runs, oldest started first', () => {
    const path = temporaryLedgerPath()
    open(path).close()
    seedRuns(path, [
      run({ id: 'finished-late', startedAt: 900, state: 'finished', endedAt: 950 }),
      run({ id: 'running-late', startedAt: 300 }),
      run({ id: 'failed-early', startedAt: 100, state: 'failed', endedAt: 150 }),
      run({ id: 'human-middle', startedAt: 200, state: 'needs-human' }),
      run({ id: 'archived-early', startedAt: 25, state: 'archived', endedAt: 30 }),
      run({ id: 'launching-first', startedAt: 10, state: 'launching' }),
      run({ id: 'recovering-middle', startedAt: 250, state: 'recovering' }),
      run({ id: 'running-early', startedAt: 50 })
    ])

    const store = open(path)
    expect(store.listOpenRuns().map((openRun) => openRun.id)).toEqual([
      'launching-first',
      'running-early',
      'recovering-middle',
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
      agentArgs: '--model opus --effort high',
      agentEnv: { HTTPS_PROXY: 'http://proxy:3128' },
      cwd: '/repo/work',
      environmentId: 'worktree:/repo/work',
      ptyId: 'pty-42',
      worktreeId: 'repo::/repo/work'
    })
    seedRuns(path, [seeded])

    expect(open(path).listOpenRuns()).toEqual([seeded])
  })

  it('reads an unknown pty id back as the empty string', () => {
    const path = temporaryLedgerPath()
    open(path).close()
    seedRuns(path, [run({ id: 'run-1', startedAt: 42 })])

    expect(open(path).listOpenRuns()[0].ptyId).toBe('')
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

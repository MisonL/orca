import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { ledgerFileExists, openLedgerReadOnly } from './open-ledger-readonly'
import { LEDGER_FILE_NAME, openLedger, type LedgerReader } from './store'
import { LEDGER_SCHEMA_VERSION } from './schema'

const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-ledger-readonly-'))
  temporaryDirectories.push(directory)
  return directory
}

function ledgerPathIn(directory: string): string {
  return join(directory, LEDGER_FILE_NAME)
}

/** Everything the ledger directory holds, by name and by content: the state a read must not disturb. */
function directoryState(directory: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(directory)
      .sort()
      .map((file) => [
        file,
        createHash('sha256')
          .update(readFileSync(join(directory, file)))
          .digest('hex')
      ])
  )
}

function seed(store: ReturnType<typeof openLedger>): void {
  store.upsertProject({
    id: 'project-1',
    worktreeId: 'repo::/repo',
    kind: 'git',
    permissionLevel: 'standard'
  })
  store.createTask({ id: 'task-1', projectId: 'project-1', goal: 'ship it', acceptance: 'tests' })
  store.startRun({
    id: 'run-1',
    taskId: 'task-1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/repo',
    environmentId: '/repo',
    ptyId: 'pty-1'
  })
  store.appendEvent({ runId: 'run-1', kind: 'started', payload: '{}', at: Date.now() })
  store.appendProjectEvent(
    'project-1',
    'launch-failed',
    JSON.stringify({ reason: 'agent_session_exited_during_start' }),
    Date.now()
  )
  store.addProjectNote('project-1', 'look at this later', Date.now() + 1)
}

/** A ledger closed cleanly: no -wal, no -shm, every frame checkpointed. */
function cleanLedger(): string {
  const directory = temporaryDirectory()
  const store = openLedger(ledgerPathIn(directory))
  seed(store)
  store.close()
  return directory
}

/**
 * A crash image: the files of a ledger whose connection is still holding un-checkpointed frames,
 * copied out as they are, so the copy replays its WAL exactly like a ledger the app died on.
 */
function crashedLedger(options: { keepShm?: boolean } = {}): string {
  const live = temporaryDirectory()
  const store = openLedger(ledgerPathIn(live))
  seed(store)
  const fixture = temporaryDirectory()
  for (const file of readdirSync(live)) {
    copyFileSync(join(live, file), join(fixture, file))
  }
  store.close()
  if (options.keepShm === false) {
    unlinkSync(join(fixture, `${LEDGER_FILE_NAME}-shm`))
  }
  return fixture
}

function readEverything(reader: LedgerReader): void {
  expect(reader.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
  expect(reader.listRuns().map((run) => run.id)).toEqual(['run-1'])
  expect(reader.listOpenRuns().map((run) => run.id)).toEqual(['run-1'])
  expect(reader.getRun('run-1')?.projectId).toBe('project-1')
  expect(reader.listEvents('run-1').map((event) => event.kind)).toEqual(['started'])
  // §5: the CLI recomputes the view's pending count, so the read half must reach project events.
  expect(reader.listProjects().map((project) => project.id)).toEqual(['project-1'])
  expect(reader.listProjectEvents('project-1').map((event) => event.kind)).toEqual([
    'launch-failed',
    'note'
  ])
  // D-M5-17: `steward ledger list` reads the cost marker through this snapshot, so the forwarded
  // method must reach it too (an un-forwarded key is a type error, and without the type checker it
  // throws at the first call rather than reading as absent).
  expect(reader.costUnavailable()).toBeNull()
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('ledgerFileExists', () => {
  it('reports a missing ledger without creating it', () => {
    const directory = temporaryDirectory()

    expect(ledgerFileExists(ledgerPathIn(directory))).toBe(false)
    expect(readdirSync(directory)).toEqual([])
  })
})

describe('openLedgerReadOnly', () => {
  it('leaves a cleanly closed ledger exactly as it was', () => {
    const directory = cleanLedger()
    const before = directoryState(directory)

    const reader = openLedgerReadOnly(ledgerPathIn(directory))
    try {
      readEverything(reader)
    } finally {
      reader.close()
    }

    // Even the sidecar set is unchanged: a WAL-mode ledger would otherwise gain -wal/-shm.
    expect(directoryState(directory)).toEqual(before)
  })

  it('reads a crash image, replaying its pending WAL, without touching the crash image', () => {
    const directory = crashedLedger()
    expect(readFileSync(join(directory, `${LEDGER_FILE_NAME}-wal`)).length).toBeGreaterThan(0)
    const before = directoryState(directory)

    const reader = openLedgerReadOnly(ledgerPathIn(directory))
    try {
      // The rows only exist in the WAL, so this proves the copy replayed it.
      readEverything(reader)
    } finally {
      reader.close()
    }

    expect(directoryState(directory)).toEqual(before)
  })

  it('reads a crash image that lost its -shm, without touching it', () => {
    const directory = crashedLedger({ keepShm: false })
    const before = directoryState(directory)

    const reader = openLedgerReadOnly(ledgerPathIn(directory))
    try {
      readEverything(reader)
    } finally {
      reader.close()
    }

    expect(directoryState(directory)).toEqual(before)
  })

  it('removes its snapshot on close, and closing twice is harmless', () => {
    const directory = cleanLedger()
    const reader = openLedgerReadOnly(ledgerPathIn(directory))

    reader.close()
    expect(() => reader.close()).not.toThrow()
    expect(readdirSync(directory)).toHaveLength(1)
  })

  it('hands out reads only, never the write half of the store', () => {
    const reader = openLedgerReadOnly(ledgerPathIn(cleanLedger()))
    try {
      expect('appendEvent' in reader).toBe(false)
      expect('startRun' in reader).toBe(false)
      expect('finishRun' in reader).toBe(false)
    } finally {
      reader.close()
    }
  })

  it('does not create a ledger that is not there', () => {
    const directory = temporaryDirectory()

    expect(() => openLedgerReadOnly(ledgerPathIn(directory))).toThrow(/steward_ledger_unreadable/)
    expect(readdirSync(directory)).toEqual([])
  })

  it('reports a file that is not a ledger instead of repairing it', () => {
    const directory = temporaryDirectory()
    const path = ledgerPathIn(directory)
    writeFileSync(path, 'not a database')

    expect(() => openLedgerReadOnly(path)).toThrow(/steward_ledger_unreadable/)
    expect(readFileSync(path).toString()).toBe('not a database')
    expect(readdirSync(directory)).toEqual([LEDGER_FILE_NAME])
  })

  it('reports a schema version it cannot read instead of migrating', () => {
    const directory = cleanLedger()
    const path = ledgerPathIn(directory)
    const newer = new SyncDatabase(path)
    newer.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION + 1}`)
    newer.close()
    const before = directoryState(directory)

    expect(() => openLedgerReadOnly(path)).toThrow(/steward_ledger_unreadable/)
    expect(directoryState(directory)).toEqual(before)

    const check = new SyncDatabase(path)
    try {
      expect(Number(check.prepare('PRAGMA user_version').get()?.user_version)).toBe(
        LEDGER_SCHEMA_VERSION + 1
      )
    } finally {
      check.close()
    }
  })
})

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { ledgerFileExists, openLedgerReadOnly } from './open-ledger-readonly'
import { openLedger, type LedgerStore } from './store'
import { LEDGER_SCHEMA_VERSION } from './schema'

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-ledger-readonly-'))
  temporaryDirectories.push(directory)
  return directory
}

function temporaryLedgerPath(): string {
  return join(temporaryDirectory(), 'ledger.db')
}

/** A real ledger with one run, written through the normal write path. */
function seedLedger(path: string): void {
  const store = openLedger(path)
  openStores.push(store)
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
  store.close()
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

describe('ledgerFileExists', () => {
  it('reports a missing ledger without creating it', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'ledger.db')

    expect(ledgerFileExists(path)).toBe(false)
    expect(readdirSync(directory)).toEqual([])
  })
})

describe('openLedgerReadOnly', () => {
  it('reads an existing ledger and leaves it byte-identical', () => {
    const path = temporaryLedgerPath()
    seedLedger(path)
    const before = readFileSync(path)

    const store = openLedgerReadOnly(path)
    try {
      expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
      expect(store.listRuns().map((run) => run.id)).toEqual(['run-1'])
      expect(store.listEvents('run-1').map((event) => event.kind)).toEqual(['started'])
    } finally {
      store.close()
    }

    expect(Buffer.compare(readFileSync(path), before)).toBe(0)
  })

  it('refuses to write through the read-only connection', () => {
    const path = temporaryLedgerPath()
    seedLedger(path)

    const store = openLedgerReadOnly(path)
    try {
      expect(() =>
        store.appendEvent({ runId: 'run-1', kind: 'report', payload: '{}', at: Date.now() })
      ).toThrow(/readonly|query_only|attempt to write/i)
    } finally {
      store.close()
    }

    const after = openLedgerReadOnly(path)
    try {
      expect(after.listEvents('run-1').map((event) => event.kind)).toEqual(['started'])
    } finally {
      after.close()
    }
  })

  it('does not create a ledger that is not there', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'ledger.db')

    expect(() => openLedgerReadOnly(path)).toThrow(/steward_ledger_unreadable/)
    expect(readdirSync(directory)).toEqual([])
  })

  it('reports a file that is not a ledger instead of repairing it', () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'ledger.db')
    writeFileSync(path, 'not a database')

    expect(() => openLedgerReadOnly(path)).toThrow(/steward_ledger_unreadable/)
    expect(readFileSync(path).toString()).toBe('not a database')
    expect(readdirSync(directory)).toEqual(['ledger.db'])
  })

  it('reports a schema version it cannot read instead of migrating', () => {
    const path = temporaryLedgerPath()
    seedLedger(path)
    const newer = new SyncDatabase(path)
    newer.exec('PRAGMA user_version = 6')
    newer.close()

    expect(() => openLedgerReadOnly(path)).toThrow(/steward_ledger_unreadable/)

    const check = new SyncDatabase(path)
    try {
      expect(Number(check.prepare('PRAGMA user_version').get()?.user_version)).toBe(6)
    } finally {
      check.close()
    }
  })
})

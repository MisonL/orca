/**
 * The narrow evidence write (M4 design §6.3, C-M4-19.1/.5). What is pinned here is the boundary
 * the design rests on, not the happy path alone:
 *
 * 1. it works on a **v8 ledger without creating v9 objects** — the only writer allowed to run while
 *    the file is older than this build;
 * 2. it works on v9 too, because it names v1 columns only;
 * 3. the marker stops it, and says so, instead of writing into a half-migrated file;
 * 4. a missing run or a missing file is a reported refusal, never a throw: the command already ran
 *    and its exit code is the process's, so a failed write must not take its place.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { appendCommandEvidence } from './command-evidence'
import { raiseTransitionMarker, transitionMarkerPath } from './ledger-transition'
import { openLedger } from './store'
import { createV8Ledger } from './store-schema-v8-fixture.test-support'

const temporaryDirectories: string[] = []

function temporaryLedgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-evidence-'))
  temporaryDirectories.push(directory)
  return join(directory, 'steward-ledger.db')
}

function commandEvents(path: string): unknown[] {
  const db = new SyncDatabase(path)
  try {
    return db
      .prepare("SELECT payload FROM steward_events WHERE kind = 'command' ORDER BY id")
      .all()
      .map((row) => JSON.parse(String(row.payload)) as unknown)
  } finally {
    db.close()
  }
}

function tables(path: string): string[] {
  const db = new SyncDatabase(path)
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name))
  } finally {
    db.close()
  }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('appendCommandEvidence', () => {
  it('writes on a v8 ledger without creating any v9 table', () => {
    // This is the case C-M4-19.1 exists for: the upgrade landed, the drain point has not been
    // reached, and the file must stay readable by the older binary.
    // Mutation: write through the store instead of explicit columns (`openLedger(...).appendEvent`)
    // — the open migrates the file and the v8 stamp assertion below turns red.
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const before = tables(path)
    const result = appendCommandEvidence(path, 'run1', '{"command":"npm test","exitCode":0}', 99)
    expect(result).toEqual({ written: true })
    expect(commandEvents(path)).toEqual([{ command: 'npm test', exitCode: 0 }])
    expect(tables(path)).toEqual(before)
    const db = new SyncDatabase(path)
    try {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(8)
    } finally {
      db.close()
    }
  })

  it('writes on a v9 ledger too: every column it names existed before v9', () => {
    const path = temporaryLedgerPath()
    // A fresh v9 ledger, with one run written by raw SQL so the test does not depend on `startRun`'s
    // dedupe rules — the only thing under test here is the evidence statement on a v9 shape.
    openLedger(path).close()
    const seed = new SyncDatabase(path)
    try {
      seed
        .prepare(
          `INSERT INTO steward_runs (id, taskId, agent, launchCommand, cwd, environmentId, state, startedAt)
           VALUES ('run9', 't9', 'claude', 'claude', '/tmp/a', 'env1', 'running', 1)`
        )
        .run()
    } finally {
      seed.close()
    }
    expect(appendCommandEvidence(path, 'run9', '{"command":"ls","exitCode":0}', 1)).toEqual({
      written: true
    })
    expect(commandEvents(path)).toEqual([{ command: 'ls', exitCode: 0 }])
  })

  it('refuses while the migration marker is up, and writes nothing', () => {
    // Mutation: drop the `isMigrationInFlight` check — the write lands in a file that is being
    // migrated and this test fails on both assertions.
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    raiseTransitionMarker(path, 1)
    const result = appendCommandEvidence(path, 'run1', '{"command":"npm test","exitCode":0}')
    expect(result).toEqual({ written: false, reason: 'migration-in-progress' })
    expect(commandEvents(path)).toEqual([])
  })

  it('refuses for a run the ledger does not hold', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    expect(appendCommandEvidence(path, 'nope', '{}')).toMatchObject({
      written: false,
      reason: 'no-such-run'
    })
  })

  it('refuses for a ledger that does not exist, without creating one', () => {
    const path = temporaryLedgerPath()
    expect(appendCommandEvidence(path, 'run1', '{}')).toMatchObject({
      written: false,
      reason: 'no-such-run'
    })
    expect(tables(path)).toEqual([])
  })

  it('reports an unreadable file instead of throwing', () => {
    const path = temporaryLedgerPath()
    writeFileSync(path, 'this is not a database')
    expect(appendCommandEvidence(path, 'run1', '{}')).toMatchObject({
      written: false,
      reason: 'unreadable'
    })
  })

  it('the marker path it consults is the one the migration raises', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    writeFileSync(transitionMarkerPath(path), 'garbage')
    // Unreadable marker still blocks — see `ledger-transition.test.ts` for why that is deliberate.
    expect(appendCommandEvidence(path, 'run1', '{}')).toMatchObject({
      written: false,
      reason: 'migration-in-progress'
    })
  })
})

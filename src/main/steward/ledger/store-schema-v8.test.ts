import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { isPendingProjectEventKind } from '../../../shared/steward-view-types'
import SyncDatabase from '../../sqlite/sync-database'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { openLedgerDatabase } from './open-ledger'
import { ledgerStoreOn, openLedger, STEWARD_LEDGER_UNREADABLE, type LedgerStore } from './store'

/*
 * Schema v8 (design §3): every upgrade source 1..7 ends at the same shape, in three ordered steps
 * (tables and plain indexes -> columns -> the dedupe index that needs one of those columns). Split
 * from store-schema.test.ts to stay inside the per-file line budget. Every version's fixture is
 * literal DDL — never today's `CREATE_LEDGER_SQL` — so a constant that drifts away from the
 * migration cannot keep these green.
 */

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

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

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-v8-'))
  temporaryDirectories.push(directory)
  return directory
}

function temporaryLedgerPath(): string {
  return join(temporaryDirectory(), 'ledger.db')
}

function openAt(path: string): LedgerStore {
  const store = openLedger(path)
  openStores.push(store)
  return store
}

function raw<T>(path: string, read: (db: SyncDatabase) => T): T {
  const db = new SyncDatabase(path)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

/** One literal DDL block per version step: a vN file is the first N blocks, never today's DDL. */
const V1_TABLES_SQL = `
CREATE TABLE steward_projects (
  id TEXT PRIMARY KEY, worktreeId TEXT NOT NULL, kind TEXT NOT NULL,
  permissionLevel TEXT NOT NULL, createdAt INTEGER NOT NULL
);
CREATE TABLE steward_tasks (
  id TEXT PRIMARY KEY, projectId TEXT NOT NULL, goal TEXT NOT NULL,
  acceptance TEXT NOT NULL, state TEXT NOT NULL, createdAt INTEGER NOT NULL
);
CREATE TABLE steward_runs (
  id TEXT PRIMARY KEY, taskId TEXT NOT NULL, agent TEXT NOT NULL, providerSessionId TEXT,
  launchCommand TEXT NOT NULL, cwd TEXT NOT NULL, environmentId TEXT NOT NULL,
  state TEXT NOT NULL, startedAt INTEGER NOT NULL, endedAt INTEGER
);
CREATE INDEX steward_runs_taskId ON steward_runs (taskId);
CREATE TABLE steward_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL, kind TEXT NOT NULL,
  payload TEXT NOT NULL, at INTEGER NOT NULL
);
`
const V2_COLUMNS_SQL = `
ALTER TABLE steward_runs ADD COLUMN agent_args TEXT NOT NULL DEFAULT '';
ALTER TABLE steward_runs ADD COLUMN agent_env TEXT NOT NULL DEFAULT '{}';
CREATE INDEX steward_events_runId ON steward_events (runId);
`
const V3_COLUMNS_SQL = `ALTER TABLE steward_runs ADD COLUMN agent_command TEXT NOT NULL DEFAULT '';`
const V4_COLUMNS_SQL = `ALTER TABLE steward_runs ADD COLUMN pty_id TEXT NOT NULL DEFAULT '';`
const V5_COLUMNS_SQL = `ALTER TABLE steward_runs ADD COLUMN worktree_id TEXT NOT NULL DEFAULT '';`
const V6_TABLE_SQL = `
CREATE TABLE steward_project_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, projectId TEXT NOT NULL, kind TEXT NOT NULL,
  payload TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX steward_project_events_project ON steward_project_events (projectId, id);
`
const V7_COLUMNS_SQL = `
ALTER TABLE steward_runs ADD COLUMN handledAt INTEGER;
ALTER TABLE steward_project_events ADD COLUMN handledAt INTEGER;
`

/** The literal steps from v1 through each version; a vN file is built by running the first N. */
const DDL_THROUGH_VERSION: Record<number, readonly string[]> = {
  1: [V1_TABLES_SQL],
  2: [V2_COLUMNS_SQL],
  3: [V3_COLUMNS_SQL],
  4: [V4_COLUMNS_SQL],
  5: [V5_COLUMNS_SQL],
  6: [V6_TABLE_SQL],
  7: [V7_COLUMNS_SQL]
}

type LedgerFileOptions = {
  /** The run's `handledAt` (v7 fixtures only); a marked run by default, since v7 is where a person can answer. */
  runHandledAt?: number | null
}

function upgradeTo(db: SyncDatabase, version: number): void {
  for (let v = 1; v <= version; v += 1) {
    for (const sql of DDL_THROUGH_VERSION[v]) {
      db.exec(sql)
    }
  }
  db.exec(`PRAGMA user_version = ${version}`)
}

/** A ledger file at exactly `version`, seeded with one project, one task and one run. */
function makeLedgerFileAtVersion(version: number, options: LedgerFileOptions = {}): string {
  const path = temporaryLedgerPath()
  raw(path, (db) => {
    if (version === 99) {
      // An unknown stamp over an otherwise readable file: the refusal must come from the stamp alone.
      upgradeTo(db, 1)
      db.exec('PRAGMA user_version = 99')
      return
    }
    upgradeTo(db, version)
    db.prepare('INSERT INTO steward_projects VALUES (?, ?, ?, ?, ?)').run(
      'p1',
      'w1',
      'git',
      'standard',
      1
    )
    db.prepare('INSERT INTO steward_tasks VALUES (?, ?, ?, ?, ?, ?)').run(
      't1',
      'p1',
      'g',
      'a',
      'needs-human',
      2
    )
    db.prepare(
      `INSERT INTO steward_runs (id, taskId, agent, launchCommand, cwd, environmentId, state, startedAt, endedAt)
       VALUES ('run-1', 't1', 'claude', 'claude', '/w', '/w', 'needs-human', 3, 4)`
    ).run()
    db.prepare(
      "INSERT INTO steward_events (runId, kind, payload, at) VALUES ('run-1', 'started', '{}', 3)"
    ).run()
    if (version >= 6) {
      db.prepare(
        "INSERT INTO steward_project_events (projectId, kind, payload, at) VALUES ('p1', 'note', '{}', 5)"
      ).run()
    }
    if (version >= 7) {
      // v7 is where a person's answer can be recorded, so the fixture marks the run as answered.
      db.prepare('UPDATE steward_runs SET handledAt = ? WHERE id = ?').run(
        options.runHandledAt ?? 6,
        'run-1'
      )
    }
  })
  return path
}

function rawUserVersion(path: string): number {
  return raw(path, (db) => Number(db.prepare('PRAGMA user_version').get()?.user_version))
}

/** Row counts for every table seeded across versions; a table the version lacks counts as 0. */
function rawCounts(path: string): { runs: number; events: number; projectEvents: number } {
  return raw(path, (db) => {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name))
    )
    const count = (table: string): number =>
      tables.has(table) ? Number(db.prepare(`SELECT count(*) AS c FROM ${table}`).get()?.c) : 0
    return {
      runs: count('steward_runs'),
      events: count('steward_events'),
      projectEvents: count('steward_project_events')
    }
  })
}

function rawColumns(db: SyncDatabase, table: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => String(row.name))
}

/** `PRAGMA table_info` for one column. The caller reads `type` / `dflt_value` / `notnull` off it. */
function rawColumnInfo(db: SyncDatabase, table: string, column: string): SqliteRow {
  const info = db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .find((row) => row.name === column)
  if (!info) {
    throw new Error(`${table}.${column} does not exist`)
  }
  return info
}

function rawIndexNames(path: string, table: string): string[] {
  return raw(path, (db) =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
      .all(table)
      .map((row) => String(row.name))
  )
}

/**
 * Open a ledger file in a separate process, so two real processes can race one upgrade. The child is
 * a small ESM script run with tsx's loader (the repository's TypeScript runner), importing the real
 * `openLedger`; it exits 0 only when the open and its migration succeeded.
 */
function spawnOpenLedger(path: string): Promise<{ exitCode: number | null; stderr: string }> {
  const directory = temporaryDirectory()
  const script = join(directory, 'open-ledger.mjs')
  const storeUrl = pathToFileURL(join(import.meta.dirname, 'store.ts')).href
  writeFileSync(
    script,
    `import { openLedger } from ${JSON.stringify(storeUrl)}\n` +
      'openLedger(process.argv[2]).close()\n'
  )
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', script, path],
      { cwd: process.cwd() },
      (error, _stdout, stderr) => {
        if (error && error.code === undefined) {
          // No exit code: the child never ran (EACCES/ENOENT/broken loader). Throwing inside this
          // callback would only surface as an unhandled rejection and a timeout, so report it as a
          // failed child and let the assertion print the reason.
          resolve({ exitCode: -1, stderr: String(error) })
          return
        }
        resolve({ exitCode: error ? Number(error.code) : 0, stderr: String(stderr) })
      }
    )
  })
}

describe('schema v8', () => {
  it.each([1, 2, 3, 4, 5, 6, 7] as const)(
    'upgrades a v%i ledger in place without touching its rows',
    (version) => {
      const file = makeLedgerFileAtVersion(version)
      const before = rawCounts(file)
      const store = openAt(file)
      expect(rawUserVersion(file)).toBe(LEDGER_SCHEMA_VERSION)
      expect(rawCounts(file)).toMatchObject({
        runs: before.runs,
        events: before.events,
        projectEvents: before.projectEvents
      })
      expect(store.getRun('run-1')?.state).toBe('needs-human')
      expect(store.getRun('run-1')?.handled).toBe(version >= 7)
      expect(store.getRun('run-1')?.attemptOf).toBeNull()
    }
  )

  it('creates the full current shape on a fresh ledger', () => {
    const db = openLedgerDatabase(':memory:')
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name))
      expect(tables).toEqual(
        expect.arrayContaining([
          'steward_decisions',
          'steward_router_overrides',
          'steward_run_outcomes'
        ])
      )
      expect(rawColumns(db, 'steward_decisions')).toEqual([
        'id',
        'projectId',
        'taskId',
        'runId',
        'triggerId',
        'stage',
        'ruleVersion',
        'snapshotJson',
        'snapshotDigest',
        'at',
        'rule',
        'verdictKind',
        'reason',
        'inputJson',
        'producedJson',
        'triggerJson',
        'draftJson',
        'draftDigest',
        'updatedAt'
      ])
      expect(rawColumnInfo(db, 'steward_runs', 'attemptOf').type).toBe('TEXT')
      expect(rawColumnInfo(db, 'steward_runs', 'baseSha').type).toBe('TEXT')
      expect(rawColumnInfo(db, 'steward_tasks', 'attemptCount').dflt_value).toBe('0')
      expect(rawColumnInfo(db, 'steward_tasks', 'attemptCount').notnull).toBe(1)
    } finally {
      db.close()
    }
  })

  it('adds the dedupe index only after its column exists', () => {
    const file = makeLedgerFileAtVersion(7)
    openAt(file)
    expect(rawIndexNames(file, 'steward_project_events')).toContain('steward_project_events_dedupe')
  })

  it('keeps the v8 dedupe index partial, so events without a key may repeat', () => {
    const file = makeLedgerFileAtVersion(7)
    openAt(file)
    raw(file, (db) => {
      const insert = db.prepare(
        "INSERT INTO steward_project_events (projectId, kind, payload, at, dedupeKey) VALUES ('p1', 'note', '{}', 1, ?)"
      )
      insert.run(null)
      insert.run(null)
      insert.run('stall:t1')
      expect(() => insert.run('stall:t1')).toThrow(/UNIQUE/)
    })
  })

  it('refuses an unknown version stamp and accepts every version with a path', () => {
    expect(() => openLedger(makeLedgerFileAtVersion(99))).toThrow(STEWARD_LEDGER_UNREADABLE)
    expect(() => openLedger(makeLedgerFileAtVersion(7))).not.toThrow()
  })

  // Two tiers, because the loser is blocked at a different point in each: a v6 file still has to gain
  // the project-event table and the two v7 marker columns, a v7 file only the v8 objects.
  it.each([6, 7] as const)(
    'two processes upgrading the same v%i file both end at v8',
    async (version) => {
      const file = makeLedgerFileAtVersion(version)
      const before = rawCounts(file)
      const [a, b] = await Promise.all([spawnOpenLedger(file), spawnOpenLedger(file)])
      // Both must survive the race: the loser's upgrade finds the winner's work already done.
      expect([a.exitCode, b.exitCode], a.stderr + b.stderr).toEqual([0, 0])
      expect(rawUserVersion(file)).toBe(LEDGER_SCHEMA_VERSION)
      expect(rawCounts(file)).toEqual(before)
    }
  )

  it('reads back every new event kind', () => {
    const s = ledgerStoreOn(openLedgerDatabase(':memory:'))
    for (const kind of ['command', 'evidence-bypass'] as const) {
      s.appendEvent({ runId: 'r1', kind, payload: '{}', at: 1 })
      expect(s.listEvents('r1').at(-1)?.kind).toBe(kind)
    }
    for (const kind of [
      'decision-pending',
      'evidence-passed',
      'budget-stop',
      'admission-deferred',
      'stalled',
      'router-error',
      'interrupted'
    ] as const) {
      s.appendProjectEvent('p1', kind, '{}', 1)
      expect(s.listProjectEvents('p1').at(-1)?.kind).toBe(kind)
    }
    // Writable is not the same as visible: `admission-deferred` is a queue position, never a card.
    expect(isPendingProjectEventKind('stalled')).toBe(true)
    expect(isPendingProjectEventKind('interrupted')).toBe(true)
    expect(isPendingProjectEventKind('admission-deferred')).toBe(false)
  })
})

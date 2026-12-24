/**
 * v14's own contract (M5 §4.2/§4.7): look identity rides on the task row (`source`), and look's
 * runtime facts live in two additive tables. Files already stamped v13 exist on disk, and
 * `inspectLedger` reports a stamped file that lacks one of its own tables or columns as unreadable,
 * so a v13 file must (a) open, (b) gain the column and both tables, and (c) keep every row it had.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { openLedger, type LedgerStore } from './store'

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function raw<T>(path: string, read: (db: SyncDatabase) => T): T {
  const db = new SyncDatabase(path)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function freshPath(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return join(directory, 'ledger.db')
}

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/**
 * A file indistinguishable from what this branch's earlier builds wrote: the current shape stamped
 * down to v13, with the two v14 tables dropped and the `source` column removed from tasks.
 */
function createV13Ledger(path: string): void {
  openLedger(path).close()
  raw(path, (db) => {
    db.exec('DROP TABLE steward_suggestions')
    db.exec('DROP TABLE steward_look_state')
    db.exec('ALTER TABLE steward_tasks DROP COLUMN source')
    db.exec('PRAGMA user_version = 13')
  })
}

describe('schema v14', () => {
  // The version stamp itself is pinned by `store-schema-v15.test.ts` now: this file proves a
  // stamped-13 (and, via it, every older) file still opens and gains the v14 objects.
  it('opens a v13 file by upgrading it, keeps its tasks, and serves the source column', () => {
    const path = freshPath('steward-v14-')
    createV13Ledger(path)
    raw(path, (db) => {
      db.exec(
        "INSERT INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt) VALUES ('p1', 'r::/r', 'git', 'standard', 1)"
      )
      db.exec(
        "INSERT INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt) VALUES ('t1', 'p1', 'g', 'a', 'running', 1)"
      )
    })
    const store = openLedger(path)
    openStores.push(store)

    // Mutation: drop the v13→v14 step from MIGRATION_STEPS → a stamped-13 file is reported
    // unreadable (`ledger is stamped v13 but lacks steward_look_state`) and never opens.
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    expect(store.getTask('t1')).toMatchObject({ id: 't1', source: '' })
  })

  it('creates the look tables with exactly the columns the store will write', () => {
    const path = freshPath('steward-v14-')
    const store = openLedger(path)
    openStores.push(store)
    const lookColumns = raw(path, (db) =>
      db
        .prepare('PRAGMA table_info(steward_look_state)')
        .all()
        .map((row) => String(row.name))
    )
    // Spelled out literally: a column renamed together with its DDL must not keep this green.
    expect(lookColumns).toEqual([
      'projectId',
      'lastLookAt',
      'failureStreak',
      'pausedAt',
      'pausedReason',
      'lastClassifiedRunId',
      'updatedAt'
    ])
    const suggestionColumns = raw(path, (db) =>
      db
        .prepare('PRAGMA table_info(steward_suggestions)')
        .all()
        .map((row) => String(row.name))
    )
    expect(suggestionColumns).toEqual([
      'id',
      'projectId',
      'runId',
      'key',
      'title',
      'why',
      'ask',
      'link',
      'status',
      'createdAt',
      'resolvedAt',
      'updatedAt',
      'resolutionNote'
    ])
    const indexes = raw(path, (db) =>
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name = 'steward_suggestions'"
        )
        .all()
        .map((row) => String(row.name))
    )
    expect(indexes).toContain('steward_suggestions_run_key')
    expect(indexes).toContain('steward_suggestions_open')
  })
})

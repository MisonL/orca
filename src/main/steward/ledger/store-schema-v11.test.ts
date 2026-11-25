/**
 * v11's own contract (M4 §6.4): two tables gain the `updatedAt` the remote cursor reads, and every
 * file that predates them reaches it — with all its rows, whose stamps the backfill assigns.
 *
 * The case that matters is the one this branch produces on disk: builds already stamped files at v10,
 * and `inspectLedger` reports a stamped file that lacks one of its own columns as unreadable. So a
 * v10 file must (a) open, (b) gain the two columns, (c) keep every row, and (d) have the cursor
 * raised over the newly stamped rows so a pre-upgrade reader is handed them once.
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
 * A file indistinguishable from what this branch's earlier builds wrote: the current shape, stamped
 * down to v10, with the two v11 columns taken back out. SQLite cannot drop a column in every version
 * this repo supports, so the table is rebuilt the way `ALTER` would have left it — the v10 shape —
 * and only the ledger's own rows are carried over.
 */
function createV10Ledger(path: string): void {
  openLedger(path).close()
  raw(path, (db) => {
    db.exec('ALTER TABLE steward_projects DROP COLUMN updatedAt')
    db.exec('ALTER TABLE steward_tasks DROP COLUMN updatedAt')
    db.exec('PRAGMA user_version = 10')
  })
}

describe('schema v11', () => {
  it('opens a v10 file by upgrading it, stamps every row, and raises the cursor past them', () => {
    const directory = mkdtempSync(join(tmpdir(), 'steward-v11-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'ledger.db')
    createV10Ledger(path)
    raw(path, (db) => {
      db.exec(
        "INSERT INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt) VALUES ('p1', 'r::/r', 'git', 'standard', 1), ('p2', 'r::/s', 'folder', 'full', 2)"
      )
      db.exec(
        "INSERT INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt) VALUES ('t1', 'p1', 'g', 'a', 'running', 3), ('t2', 'p1', 'g2', 'a', 'running', 3)"
      )
    })
    const store = openLedger(path)
    openStores.push(store)
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    const { projectStamps, taskStamps, cursor } = raw(path, (db) => ({
      projectStamps: db
        .prepare('SELECT updatedAt FROM steward_projects ORDER BY id')
        .all()
        .map((row) => Number(row.updatedAt)),
      taskStamps: db
        .prepare('SELECT updatedAt FROM steward_tasks ORDER BY id')
        .all()
        .map((row) => Number(row.updatedAt)),
      cursor: Number(
        db.prepare("SELECT value FROM steward_cursor WHERE name = 'updatedAt'").get()?.value
      )
    }))
    expect(store.listProjects()).toHaveLength(2)
    // Mutation: leave either column NULL → the projection reads null and the row never cursors.
    for (const stamp of [...projectStamps, ...taskStamps]) {
      expect(Number.isSafeInteger(stamp)).toBe(true)
      expect(stamp).toBeGreaterThan(0)
    }
    // Mutation: stamp every backfilled row with one shared value → a limit-truncated read can never
    // page past the cut, because the cursor does not move between the rows.
    expect(new Set([...projectStamps, ...taskStamps]).size).toBe(4)
    expect(cursor).toBe(Math.max(...projectStamps, ...taskStamps))
  })
})

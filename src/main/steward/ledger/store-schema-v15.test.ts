/**
 * v15's own contract (M5 §4.10, D-M5-11): one additive column on the suggestions table — the note a
 * person leaves when dismissing. Files already stamped v14 exist on disk, and a stamped file whose
 * shape this build reads is reported unreadable, so a v14 file must (a) open, (b) gain the column,
 * and (c) read `''` for every row it already had — a dismissal that predates the note is "no reason",
 * never a missing fact. The v14 fixture below is built by removing the column from this build's
 * fresh shape: the fixture that lacks the column is the only one that can prove the column step runs.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { applyMigrationSteps } from './open-ledger'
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
 * A file indistinguishable from what the v14 builds wrote: the current shape stamped down to v14,
 * with `resolutionNote` removed from the suggestions table.
 */
function createV14Ledger(path: string): void {
  openLedger(path).close()
  raw(path, (db) => {
    db.exec('ALTER TABLE steward_suggestions DROP COLUMN resolutionNote')
    db.exec('PRAGMA user_version = 14')
  })
}

describe('schema v15', () => {
  it('is version 15', () => {
    expect(LEDGER_SCHEMA_VERSION).toBe(15)
  })

  it('opens a v14 file by adding the column, with old rows reading the empty note', () => {
    const path = freshPath('steward-v15-')
    createV14Ledger(path)
    raw(path, (db) => {
      db.exec(
        "INSERT INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt) VALUES ('p1', 'r::/r', 'git', 'standard', 1)"
      )
      db.exec(
        "INSERT INTO steward_suggestions (projectId, runId, key, title, why, ask, link, status, createdAt, resolvedAt, updatedAt) VALUES ('p1', 'r1', 'k1', 'drop the probe', 'flaky', 'remove it', NULL, 'dismissed', 1, 2, 2)"
      )
    })
    const store = openLedger(path)
    openStores.push(store)

    // Mutation: drop the v14→v15 step from MIGRATION_STEPS → a stamped-14 file opens into queries
    // that name the column and fails, or the re-probe after migrating reports it unreadable.
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    const columns = raw(path, (db) =>
      db
        .prepare('PRAGMA table_info(steward_suggestions)')
        .all()
        .map((row) => String(row.name))
    )
    expect(columns).toContain('resolutionNote')
    const note = raw(path, (db) =>
      db.prepare('SELECT resolutionNote FROM steward_suggestions WHERE id = 1').get()
    )
    expect(String(note?.resolutionNote)).toBe('')
  })

  it('refuses a file stamped v15 that lost the note column', () => {
    const path = freshPath('steward-v15-')
    openLedger(path).close()
    raw(path, (db) => {
      db.exec('ALTER TABLE steward_suggestions DROP COLUMN resolutionNote')
    })
    let thrown: unknown = null
    try {
      openLedger(path).close()
    } catch (error) {
      thrown = error
    }
    // Mutation: drop the resolutionNote registration from LEDGER_TABLE_COLUMNS → this file would
    // open as "ready" and fail on the first query that names the column, at run time.
    expect(thrown instanceof Error ? thrown.message : String(thrown)).toBe(
      'steward_ledger_unreadable'
    )
    const cause =
      thrown instanceof Error && thrown.cause instanceof Error ? thrown.cause.message : ''
    expect(cause).toContain('steward_suggestions.resolutionNote')
  })

  it('re-upgrading a v14 file that already carries the column changes nothing', () => {
    const path = freshPath('steward-v15-')
    createV14Ledger(path)
    raw(path, (db) => {
      db.exec(
        "INSERT INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt) VALUES ('p1', 'r::/r', 'git', 'standard', 1)"
      )
      db.exec(
        "INSERT INTO steward_suggestions (projectId, runId, key, title, why, ask, link, status, createdAt, resolvedAt, updatedAt) VALUES ('p1', 'r1', 'k1', 't', 'w', 'a', NULL, 'open', 1, NULL, 1)"
      )
      // Half-migrated on purpose: the column arrived, the stamp did not. The probe must accept it.
      db.exec("ALTER TABLE steward_suggestions ADD COLUMN resolutionNote TEXT NOT NULL DEFAULT ''")
    })
    const before = raw(path, (db) =>
      Number(db.prepare('SELECT count(*) AS n FROM steward_suggestions').get()?.n ?? 0)
    )

    raw(path, (db) => {
      applyMigrationSteps(db, 14)
    })

    const after = raw(path, (db) =>
      Number(db.prepare('SELECT count(*) AS n FROM steward_suggestions').get()?.n ?? 0)
    )
    expect(after).toBe(before)
    expect(
      Number(raw(path, (db) => db.prepare('PRAGMA user_version').get()?.user_version ?? 0))
    ).toBe(LEDGER_SCHEMA_VERSION)
  })
})

/**
 * v12's own contract (M4 §5.3 7H): one additive sidecar holds where an IM answer is written back,
 * and every file that predates it reaches it with every row it had.
 *
 * The case that matters is the one this branch produces on disk: builds already stamped files at
 * v11 before the sidecar existed, and `inspectLedger` reports a stamped file that lacks one of its
 * own tables as unreadable. So a v11 file must (a) open, (b) gain `steward_im_replies`, and (c)
 * keep every row it had.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { openLedger, type LedgerStore } from './store'

const CREATED_AT = 1_000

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
 * down to v11 with the one v12 table removed. v11 and v12 differ by that table alone, so this keeps
 * the fixture in step with the real v11 object set instead of hand-copying a second literal DDL.
 */
function createV11Ledger(path: string): void {
  openLedger(path).close()
  raw(path, (db) => {
    db.exec('DROP TABLE steward_im_replies')
    db.exec('PRAGMA user_version = 11')
  })
}

describe('schema v12', () => {
  it('opens a v11 file by upgrading it, keeps its rows, and serves the sidecar writes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'steward-v12-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'ledger.db')
    createV11Ledger(path)
    raw(path, (db) => {
      db.exec(
        "INSERT INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt) VALUES ('p1', 'r::/r', 'git', 'standard', 1)"
      )
    })
    const store = openLedger(path)
    openStores.push(store)

    // Mutation: drop the v11→v12 step from MIGRATION_STEPS → a stamped-11 file is reported
    // unreadable (`ledger is stamped v11 but lacks steward_im_replies`) and never opens.
    expect(store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    expect(store.listProjects()).toHaveLength(1)
    // The upgraded table is the one the store writes: the mutation that renames a column (DDL vs the
    // INSERT in saveImReply) reds this write, not just the column list below.
    store.saveImReply({
      externalId: 'im:t:a:feishu:c:d:upgraded',
      projectId: 'p1',
      source: 'feishu',
      targetJson: JSON.stringify({ kind: 'none' }),
      createdAt: CREATED_AT,
      expiresAt: null
    })
    expect(store.getImReply('im:t:a:feishu:c:d:upgraded')).toMatchObject({
      projectId: 'p1',
      source: 'feishu',
      expiresAt: null,
      consumedAt: null
    })
  })

  it('creates the sidecar with exactly the columns the store writes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'steward-v12-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'ledger.db')
    const store = openLedger(path)
    openStores.push(store)
    const columns = raw(path, (db) =>
      db
        .prepare('PRAGMA table_info(steward_im_replies)')
        .all()
        .map((row) => String(row.name))
    )
    // Spelled out literally: a column renamed together with its DDL must not keep this green.
    expect(columns).toEqual([
      'externalId',
      'projectId',
      'source',
      'targetJson',
      'createdAt',
      'expiresAt',
      'consumedAt'
    ])
  })
})

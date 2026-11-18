/**
 * The fence on every write (M4 design §6.1 item 3): a host that lost the router lease must not be
 * able to write, even though its process is still alive and its store still works. The check runs
 * inside the write's own transaction, so a takeover that lands while an operation is in flight turns
 * the operation into a rollback rather than a write beside the new owner's.
 */
import { describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { acquireLease, LEASE_TTL_MS } from '../lease/steward-lease'
import { freshFileLedger } from './store-router-fixtures.test-support'

const runInput = (session: string) => ({
  taskId: 't1',
  agent: 'claude' as const,
  providerSessionId: session,
  launchCommand: `claude --resume ${session}`,
  cwd: '/tmp/a',
  environmentId: '/tmp/a'
})

/** A second process on the same file, as the lease sees it. */
function withSecondConnection(path: string, act: (db: SyncDatabase) => void): void {
  const db = new SyncDatabase(path)
  try {
    act(db)
  } finally {
    db.close()
  }
}

function takeOver(path: string, expectedFencing: number): void {
  const now = Date.now() + LEASE_TTL_MS * expectedFencing + 1
  withSecondConnection(path, (db) => {
    expect(
      acquireLease(
        db,
        `holder-${String(expectedFencing + 1)}`,
        900 + expectedFencing,
        now,
        now - LEASE_TTL_MS,
        expectedFencing
      )
    ).toMatchObject({ acquired: true, fencing: expectedFencing + 1 })
  })
}

describe('the lease fence', () => {
  it('refuses the write of a host another process has taken over from', () => {
    const { store, path } = freshFileLedger()
    const now = Date.now()
    withSecondConnection(path, (db) => {
      expect(acquireLease(db, 'first', 111, now, now - LEASE_TTL_MS, 0)).toMatchObject({
        acquired: true,
        fencing: 1
      })
    })
    store.holdLeaseFence(1)
    expect(store.startRun(runInput('kept')).created).toBe(true)

    takeOver(path, 1)
    // Mutation: drop `assertLeaseFence` from the write funnel → this write lands and the ledger holds
    // two runs, one of them written by a process the ledger no longer recognises as the owner.
    expect(() => store.startRun(runInput('zombie'))).toThrow('is no longer the ledger')
    // The refusal is a rollback, not a partial write: the run row is not there either.
    expect(store.listRuns()).toHaveLength(1)
  })

  it('lets the write through once the fence is released', () => {
    const { store, path } = freshFileLedger()
    const now = Date.now()
    withSecondConnection(path, (db) => {
      expect(acquireLease(db, 'first', 111, now, now - LEASE_TTL_MS, 0)).toMatchObject({
        acquired: true
      })
    })
    store.holdLeaseFence(1)
    takeOver(path, 1)
    // The host stopped owning the router, so it stopped demanding the token: what it writes now is
    // its own business (a viewer's recovery still claims runs), not a decision beside the owner's.
    store.holdLeaseFence(null)
    expect(store.startRun(runInput('viewer-write')).created).toBe(true)
  })

  it('refuses when the lease row disappears under it', () => {
    const { store, path } = freshFileLedger()
    store.holdLeaseFence(1)
    withSecondConnection(path, (db) => {
      db.exec('DELETE FROM steward_lease')
    })
    // Mutation: treat "no row" as "no contention" → a process holding a token against a ledger that
    // says nothing keeps writing.
    expect(() => store.startRun(runInput('orphan'))).toThrow('is no longer the ledger')
  })
})

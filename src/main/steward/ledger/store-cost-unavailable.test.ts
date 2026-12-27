import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedger, type LedgerStore } from './store'

const directories: string[] = []
const stores: LedgerStore[] = []

function freshLedger(): { store: LedgerStore; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'steward-cost-unavailable-'))
  directories.push(directory)
  const path = join(directory, 'ledger.db')
  const store = openLedger(path)
  stores.push(store)
  return { store, path }
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed by the test
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/**
 * Q-M5-9 (12-27): a run that could not be priced leaves no `steward_run_costs` row on purpose, and
 * the ledger used to say nothing about why. The control-state marker names the last gate that said
 * no, so "no cost row" reads as a reason instead of a gap.
 */
describe('the cost-unavailable marker', () => {
  it('starts absent, so a host that never failed to price claims nothing', () => {
    const { store } = freshLedger()
    // Mutation: default a missing row to a reason → every clean ledger looks like a failure.
    expect(store.costUnavailable()).toBeNull()
  })

  it('records the reason beside the run that hit it, and a later one replaces it', () => {
    const { store } = freshLedger()
    store.noteCostUnavailable({ reason: 'usage_not_enabled', runId: 'run-1' }, 10)
    expect(store.costUnavailable()).toEqual({ reason: 'usage_not_enabled', runId: 'run-1', at: 10 })
    // The marker is the latest occurrence: an INSERT OR IGNORE would freeze the first reason forever.
    store.noteCostUnavailable({ reason: 'no_matching_session', runId: 'run-2' }, 20)
    expect(store.costUnavailable()).toEqual({
      reason: 'no_matching_session',
      runId: 'run-2',
      at: 20
    })
  })

  it('ignores a row it cannot read, so a corrupt value is never quoted as a reason', () => {
    const { store, path } = freshLedger()
    store.noteCostUnavailable({ reason: 'usage_not_enabled', runId: 'run-1' }, 10)
    const db = new SyncDatabase(path)
    try {
      db.prepare(
        "UPDATE steward_control_state SET value = '{oops' WHERE key = 'cost-unavailable'"
      ).run()
    } finally {
      db.close()
    }
    // Mutation: JSON.parse without a guard → one bad row throws out of every ledger read.
    expect(store.costUnavailable()).toBeNull()
  })
})

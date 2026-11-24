import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedger, type LedgerStore } from './store'

const directories: string[] = []
const stores: LedgerStore[] = []

function freshLedger(): { store: LedgerStore; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'steward-basis-'))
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
 * §9's basis is a fact about the host that judges: the desktop prices runs from the transcript
 * scanner, an orcad host without one counts runs. The judging host records it in the ledger so a
 * viewer process — which cannot infer the owner's wiring — can repeat it honestly.
 */
describe("the judging host's budget basis", () => {
  it('starts unknown, so a reader makes no claim about how the day is counted', () => {
    const { store } = freshLedger()
    // Mutation: default a missing row to `'session'` → a viewer quotes a basis nobody recorded.
    expect(store.budgetBasis()).toBeNull()
  })

  it('records the basis a later reader repeats, and a takeover may replace it', () => {
    const { store } = freshLedger()
    store.setBudgetBasis('run-count', 10)
    expect(store.budgetBasis()).toBe('run-count')
    // A desktop that takes the lease over from orcad prices runs; the recorded fact must follow.
    store.setBudgetBasis('session', 20)
    expect(store.budgetBasis()).toBe('session')
  })

  it('ignores a row it cannot read, so a corrupt value is never quoted as a basis', () => {
    const { store, path } = freshLedger()
    store.setBudgetBasis('session', 10)
    const db = new SyncDatabase(path)
    try {
      db.prepare(
        "UPDATE steward_control_state SET value = 'dollars-ish' WHERE key = 'budget-basis'"
      ).run()
    } finally {
      db.close()
    }
    // Mutation: return `String(row.value)` with a cast → the briefing would quote `dollars-ish`.
    expect(store.budgetBasis()).toBeNull()
  })
})

/**
 * §9's basis crosses the remote summary too: a web client or a paired device cannot see the judging
 * host's scanner wiring, so it repeats what that host recorded — and says nothing when nobody did.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { ledgerStoreOn, type LedgerStore } from '../ledger/store'
import { remoteSummary } from './remote-projection'

const directories: string[] = []
const stores: LedgerStore[] = []

function store(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-remote-summary-'))
  directories.push(directory)
  const opened = ledgerStoreOn(openLedgerDatabase(join(directory, 'ledger.db')))
  stores.push(opened)
  return opened
}

afterEach(() => {
  for (const opened of stores.splice(0)) {
    try {
      opened.close()
    } catch {
      // already closed
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('remote summary', () => {
  it('carries the basis the judging host recorded, and null before one exists', () => {
    const ledger = store()
    const db = (ledger as unknown as { db: Parameters<typeof remoteSummary>[0] }).db
    // Mutation: default a missing row to 'session' → a web client says dollars are counted while
    // the host only counts runs.
    expect(remoteSummary(db, 0, ledger).budgetBasis).toBeNull()
    ledger.setBudgetBasis('run-count', 5)
    expect(remoteSummary(db, 0, ledger).budgetBasis).toBe('run-count')
  })
})

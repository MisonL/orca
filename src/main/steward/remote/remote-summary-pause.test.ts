/**
 * §8.2's global pause crosses the remote summary: a person looking at another machine's steward must
 * be able to see that it is paused, and until when, before deciding to resume it.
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
  const directory = mkdtempSync(join(tmpdir(), 'steward-remote-pause-'))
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

describe('remote summary: the global pause', () => {
  it('repeats the ledger pause as recorded, and null without one', () => {
    const ledger = store()
    const db = (ledger as unknown as { db: Parameters<typeof remoteSummary>[0] }).db
    // Mutation: report a past pause as an active one, or default a missing row to "paused" — the
    // view would offer Resume on a steward that is running, or hide the pause that is real.
    expect(remoteSummary(db, 0, ledger).globalPausedUntil).toBeNull()
    ledger.setGlobalPauseUntil(9_000, 1_000)
    expect(remoteSummary(db, 0, ledger).globalPausedUntil).toBe(9_000)
    // The raw figure, not a filtered one: the client's own clock decides whether it is still on.
    ledger.setGlobalPauseUntil(500, 2_000)
    expect(remoteSummary(db, 0, ledger).globalPausedUntil).toBe(500)
    ledger.setGlobalPauseUntil(null, 3_000)
    expect(remoteSummary(db, 0, ledger).globalPausedUntil).toBeNull()
  })
})

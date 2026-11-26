/**
 * The upgrade's interruption record (M4 §6.3, acceptance item 12): the daemon shape marks nothing
 * because nothing is interrupted, and the window shape leaves one visible card per run per version.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addStewardChangeListener } from '../ledger/change-notifier'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { ledgerStoreOn, type LedgerStore } from '../ledger/store'
import { markInterruptedForUpgrade, upgradeInterruptKey } from './update-interrupt'

const directories: string[] = []
const stores: LedgerStore[] = []

function storeWithOpenRun(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-upgrade-'))
  directories.push(directory)
  const store = ledgerStoreOn(openLedgerDatabase(join(directory, 'ledger.db')))
  stores.push(store)
  store.upsertProject({
    id: 'p1',
    worktreeId: 'r::/tmp/r',
    kind: 'git',
    permissionLevel: 'standard'
  })
  const task = store.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: 'a' })
  store.beginAttemptRun({
    decisionId: 1,
    taskId: task.id,
    projectId: 'p1',
    goal: 'g',
    cwd: '/tmp/r'
  })
  return store
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // closed
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('markInterruptedForUpgrade', () => {
  it('daemon shape marks nothing: the PTY survives and the run continues', () => {
    const store = storeWithOpenRun()
    // Mutation: mark in daemon shape too → a continued run looks interrupted and `marked` is 1.
    expect(markInterruptedForUpgrade({ store, mode: 'daemon', version: '2.0.0' })).toEqual({
      mode: 'daemon',
      openRuns: 1,
      marked: 0
    })
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'interrupted')).toEqual([])
  })

  it('announces the interruption card on the change feed', () => {
    const store = storeWithOpenRun()
    const heard: [string, string | undefined][] = []
    const stop = addStewardChangeListener((scope, projectId) => {
      heard.push([scope, projectId])
    })
    try {
      markInterruptedForUpgrade({ store, mode: 'window', version: '2.0.0' })
    } finally {
      stop()
    }
    // Mutation: write the card without announcing → a window-mode upgrade that keeps running asks
    // "resume?" in the ledger and nowhere a person is looking.
    expect(heard).toContainEqual(['decision', 'p1'])
  })

  it('window shape leaves exactly one card per run per version', () => {
    const store = storeWithOpenRun()
    const run = store.listRuns({})[0]
    if (run === undefined) {
      throw new Error('run missing')
    }
    expect(markInterruptedForUpgrade({ store, mode: 'window', version: '2.0.0' })).toMatchObject({
      openRuns: 1,
      marked: 1
    })
    // Mutation: use a fresh key each call → the retried install writes a second card.
    expect(markInterruptedForUpgrade({ store, mode: 'window', version: '2.0.0' }).marked).toBe(0)
    const cards = store.listProjectEvents('p1').filter((e) => e.kind === 'interrupted')
    expect(cards).toHaveLength(1)
    expect(cards[0]?.dedupeKey).toBe(upgradeInterruptKey(run.id, '2.0.0'))
    expect(JSON.parse(cards[0]?.payload ?? '{}')).toMatchObject({
      detail: 'interrupted-by-upgrade',
      runId: run.id,
      version: '2.0.0'
    })
  })
})

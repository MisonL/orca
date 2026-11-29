/**
 * The window shape's pre-quit hook (M4 §6.3): only the process that owns the router writes, and the
 * hook never throws into a chain whose failure blocks the update.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { setLedger } from '../ledger/ledger-singleton'
import { ledgerStoreOn, type LedgerStore } from '../ledger/store'
import { clearRouterActions, setRouterActions } from '../router/router-actions'
import { markStewardRunsForUpdateRestart, updateVersionOf } from './update-interrupt-hook'

const directories: string[] = []
const stores: LedgerStore[] = []

function storeWithOpenRun(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-update-hook-'))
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
  clearRouterActions()
  setLedger(null)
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

describe('markStewardRunsForUpdateRestart', () => {
  it('marks when this process owns the router and its terminals die with it', () => {
    const store = storeWithOpenRun()
    setRouterActions({
      submit: async () => ({ handled: false, decisionId: 0, reason: 'nothing-to-do' }),
      handleHumanAction: async () => undefined
    })
    // Mutation: skip the router check's inverse (mark when there is NO router) → the viewer case below
    // writes into orcad's ledger.
    expect(
      markStewardRunsForUpdateRestart('2.0.0', {
        store,
        now: 5,
        daemonOwnsPersistentPtys: () => false
      })
    ).toMatchObject({
      mode: 'window',
      openRuns: 1,
      marked: 1
    })
  })

  it('does not mark when the daemon owns the terminals, because nothing is interrupted', () => {
    const store = storeWithOpenRun()
    setRouterActions({
      submit: async () => ({ handled: false, decisionId: 0, reason: 'nothing-to-do' }),
      handleHumanAction: async () => undefined
    })
    // Mutation: ignore who owns the terminals and always use the window mode → this run gets a card
    // saying an upgrade interrupted it while its PTY keeps running in the daemon.
    expect(
      markStewardRunsForUpdateRestart('2.0.0', {
        store,
        now: 5,
        daemonOwnsPersistentPtys: () => true
      })
    ).toMatchObject({ mode: 'daemon', openRuns: 1, marked: 0 })
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'interrupted')).toEqual([])
  })

  it('does not touch the ledger when another process owns the router', () => {
    const store = storeWithOpenRun()
    expect(markStewardRunsForUpdateRestart('2.0.0', { store, now: 5 })).toEqual({
      skipped: 'no-router'
    })
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'interrupted')).toEqual([])
  })

  it('answers no-ledger without a ledger, and never throws on a broken one', () => {
    expect(markStewardRunsForUpdateRestart('2.0.0')).toEqual({ skipped: 'no-ledger' })
    setRouterActions({
      submit: async () => ({ handled: false, decisionId: 0, reason: 'nothing-to-do' }),
      handleHumanAction: async () => undefined
    })
    const broken = {
      getRun: () => null,
      listOpenRuns: () => {
        throw new Error('closed')
      }
    } as unknown as LedgerStore
    // Mutation: let the catch rethrow → this call rejects and the updater aborts on a bookkeeping error.
    expect(markStewardRunsForUpdateRestart('2.0.0', { store: broken })).toEqual({
      skipped: 'no-ledger'
    })
  })
})

describe('updateVersionOf', () => {
  it('reads the version an update is about, or null', () => {
    expect(updateVersionOf({ state: 'ready', version: '1.2.3' })).toBe('1.2.3')
    expect(updateVersionOf({ state: 'idle' })).toBeNull()
  })
})

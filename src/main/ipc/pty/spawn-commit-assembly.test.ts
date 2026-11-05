import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getLedger, setLedger } from '../../steward/ledger/ledger-singleton'
import { openLedger, type LedgerStore } from '../../steward/ledger/store'
import {
  recordCommittedLaunch,
  resetRemoteLaunchWarningForTests,
  type PtySpawnCommitInput
} from './spawn-commit-assembly'

const stores: LedgerStore[] = []

function temporaryStore(): LedgerStore {
  const store = openLedger(join(mkdtempSync(join(tmpdir(), 'steward-commit-')), 'ledger.db'))
  stores.push(store)
  return store
}

/**
 * The commit carries far more than the ledger reads; this builds only the parts
 * `recordCommittedLaunch` touches, so the guard is tested without a live PTY.
 */
function commitInput(overrides: { connectionId?: string | null } = {}): PtySpawnCommitInput {
  return {
    launchRecord: {
      worktreeId: 'repo::/repo/wt',
      agentCommand: 'claude',
      agentArgs: '',
      agentEnv: {}
    },
    state: {
      cwd: '/repo/wt',
      launchCommand: 'claude',
      result: { id: 'pty-1' },
      args: { connectionId: overrides.connectionId ?? null }
    }
  } as unknown as PtySpawnCommitInput
}

beforeEach(() => {
  setLedger(null)
  resetRemoteLaunchWarningForTests()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  setLedger(null)
  for (const store of stores.splice(0)) {
    store.close()
  }
})

describe('recordCommittedLaunch', () => {
  it('records a launch this host runs', () => {
    const store = temporaryStore()
    setLedger(store)

    recordCommittedLaunch(commitInput())

    const runs = store.listOpenRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      cwd: '/repo/wt',
      worktreeId: 'repo::/repo/wt',
      environmentId: '/repo/wt',
      ptyId: 'pty-1'
    })
    expect(getLedger()).toBe(store)
  })

  it('keeps a remote launch out of the local ledger', () => {
    const store = temporaryStore()
    setLedger(store)

    recordCommittedLaunch(commitInput({ connectionId: 'ssh:build-box' }))

    // Liveness is judged against this host's daemon, so a remote run's session could never appear
    // in it: recording one would make every boot read it as dead and reopen it locally.
    expect(store.listOpenRuns()).toEqual([])
  })

  it('says once that remote launches are not recorded', () => {
    const store = temporaryStore()
    setLedger(store)

    recordCommittedLaunch(commitInput({ connectionId: 'ssh:build-box' }))
    recordCommittedLaunch(commitInput({ connectionId: 'ssh:build-box' }))

    const warnings = vi
      .mocked(console.warn)
      .mock.calls.filter((call) => String(call[0]).includes('remote agent launches'))
    expect(warnings).toHaveLength(1)
  })
})

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { terminalStartError } from '../../../shared/terminal/pty/lifecycle/terminal-start-failure'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getLedger, setLedger } from '../../steward/ledger/ledger-singleton'
import { openLedger, type LedgerStore } from '../../steward/ledger/store'
import type * as SpawnRegistration from './pane/spawn-registration'
import {
  commitPtySpawn,
  recordCommittedLaunch,
  resetRemoteLaunchWarningForTests,
  type PtySpawnCommitInput
} from './spawn-commit-assembly'

/**
 * The registration is the one step a unit test cannot reach for real (it needs a live runtime and
 * store), so it is handed in: `commitPtySpawn` reads whatever rejection this suite installs.
 */
const registration = vi.hoisted(() => ({
  rejectWith: undefined as Error | undefined
}))

vi.mock('./pane/spawn-registration', async (importOriginal) => {
  const actual = await importOriginal<typeof SpawnRegistration>()
  return {
    ...actual,
    registerPersistedPtySpawn: () =>
      registration.rejectWith === undefined ? undefined : Promise.reject(registration.rejectWith)
  }
})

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
  registration.rejectWith = undefined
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

/**
 * A commit the runtime lane performs for a fresh claude launch. Only the parts `commitPtySpawn`
 * reaches before the registration branch are filled; the registration itself is the mock above.
 */
function spawnCommitInput(
  options: { launchRecord?: PtySpawnCommitInput['launchRecord'] } = {}
): PtySpawnCommitInput {
  return {
    state: {
      deps: { sendPtySpawnedToRenderer: () => {} },
      args: { connectionId: null, cols: 80, rows: 24, tabId: undefined },
      result: { id: 'pty-early' },
      cwd: '/repo/wt',
      metadataLeafId: null,
      pendingRegistrationPtyId: null
    },
    nativeWindowsConptySpawn: false,
    seedPaneKey: null,
    registration: {
      store: undefined,
      worktreeId: 'repo::/repo/wt',
      shellOverride: undefined,
      rendererLaunchAuthority: null,
      launchedAgent: null
    },
    preAllocatedHandle: null,
    paneKey: null,
    resumeArgvDropped: false,
    codexLaunchEnv: undefined,
    launchRecord: options.launchRecord,
    initiallyHidden: false,
    hiddenDelivery: 'renderer-scoped',
    response: { id: 'pty-early' }
  } as unknown as PtySpawnCommitInput
}

const launchRecord = {
  worktreeId: 'repo::/repo/wt',
  agentCommand: 'claude',
  agentArgs: '--dangerously-skip-permissions',
  agentEnv: { ANTHROPIC_MODEL: 'opus' }
}

describe('commitPtySpawn when the agent session exits during start', () => {
  it('records one launch-failed event with only the reason and cause, and still reports registration-exited', async () => {
    const store = temporaryStore()
    setLedger(store)
    registration.rejectWith = terminalStartError('agent_session_exited_during_start', {
      kind: 'exited',
      exitCode: 1,
      initialOutputDiagnostic: 'git-bash-console-capacity'
    })

    const outcome = await commitPtySpawn(spawnCommitInput({ launchRecord }))

    expect(outcome.kind).toBe('registration-exited')
    const events = store.listProjectEvents('project:repo::/repo/wt')
    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('launch-failed')
    expect(JSON.parse(events[0].payload)).toEqual({
      reason: 'agent_session_exited_during_start',
      cause: { kind: 'exited', exitCode: 1, initialOutputDiagnostic: 'git-bash-console-capacity' }
    })
    // The payload is rendered without the sensitive-field opt-in: it names no argv, env or prompt.
    expect(events[0].payload).not.toContain('opus')
    expect(events[0].payload).not.toContain('ANTHROPIC')
    expect(events[0].payload).not.toContain('dangerously')
  })

  it('records an unknown cause when the early exit carried no classified failure', async () => {
    const store = temporaryStore()
    setLedger(store)
    // The path every non-Git-Bash early exit takes: a plain error, with no cause to report.
    registration.rejectWith = new Error('agent_session_exited_during_start')

    const outcome = await commitPtySpawn(spawnCommitInput({ launchRecord }))

    expect(outcome.kind).toBe('registration-exited')
    expect(JSON.parse(store.listProjectEvents('project:repo::/repo/wt')[0].payload)).toEqual({
      reason: 'agent_session_exited_during_start',
      cause: { kind: 'unknown', reason: 'cause_unreported' }
    })
  })

  it('records nothing for a restore, resume, reattach or shell, which carry no launch record', async () => {
    const store = temporaryStore()
    setLedger(store)
    registration.rejectWith = new Error('agent_session_exited_during_start')

    const outcome = await commitPtySpawn(spawnCommitInput())

    // The outcome is unchanged; only the ledger write is skipped, because no run ever existed.
    expect(outcome.kind).toBe('registration-exited')
    expect(store.listProjects()).toEqual([])
  })
})

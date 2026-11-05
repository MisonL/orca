import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SyncDatabase from '../sqlite/sync-database'
import { bootStewardLedger, resetStewardBootForTests, type RecoveryStep } from './boot'
import { getLedger, setLedger } from './ledger/ledger-singleton'
import { openLedger, type LedgerStore } from './ledger/store'
import type { StewardRun } from './ledger/types'

const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-boot-'))
  temporaryDirectories.push(directory)
  return directory
}

function ledgerPath(): string {
  return join(temporaryDirectory(), 'ledger.db')
}

/** One task under one project, so `startRun` has somewhere to hang the run. */
function seedTask(store: LedgerStore): string {
  const project = store.upsertProject({
    id: 'project:r::/tmp/a',
    worktreeId: 'r::/tmp/a',
    kind: 'folder',
    permissionLevel: 'standard'
  })
  const id = `task-${nextTaskId++}`
  return store.createTask({ id, projectId: project.id, goal: 'g', acceptance: '' }).id
}

let nextTaskId = 1

function startRun(
  store: LedgerStore,
  input: { cwd: string; providerSessionId?: string | null; ptyId?: string }
): StewardRun {
  return store.startRun({
    taskId: seedTask(store),
    agent: 'claude',
    agentCommand: 'claude',
    providerSessionId: input.providerSessionId ?? 'sess-1',
    launchCommand: 'claude --resume sess-1',
    agentArgs: '',
    agentEnv: {},
    cwd: input.cwd,
    environmentId: input.cwd,
    ...(input.ptyId === undefined ? {} : { ptyId: input.ptyId })
  }).run
}

function openAt(path: string): LedgerStore {
  return openLedger(path)
}

function readRuns(path: string): StewardRun[] {
  const store = openAt(path)
  try {
    return store.listOpenRuns()
  } finally {
    store.close()
  }
}

/** Terminal states leave `listOpenRuns`; read the row itself to see where a run ended up. */
function readRunState(path: string, runId: string): string {
  const db = new SyncDatabase(path)
  try {
    return String(db.prepare('SELECT state FROM steward_runs WHERE id = ?').get(runId)?.state)
  } finally {
    db.close()
  }
}

const completeProbe = (ids: string[]) => async () => ({
  ids: new Set(ids),
  complete: true
})

beforeEach(() => {
  resetStewardBootForTests()
  setLedger(null)
})

afterEach(() => {
  vi.restoreAllMocks()
  setLedger(null)
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('bootStewardLedger', () => {
  it('runs recovery once and is idempotent', async () => {
    const path = ledgerPath()
    const recover = vi.fn(async () => [])
    await bootStewardLedger({ ledgerPath: path, recover, probeLive: completeProbe([]) })
    await bootStewardLedger({ ledgerPath: path, recover, probeLive: completeProbe([]) })
    expect(recover).toHaveBeenCalledTimes(1)
  })

  it('installs the ledger so later launches are recorded', async () => {
    await bootStewardLedger({
      ledgerPath: ledgerPath(),
      recover: async () => [],
      probeLive: completeProbe([])
    })
    expect(getLedger()).not.toBeNull()
  })

  it('leaves a run whose recorded pty is still alive to the daemon and the existing pane restore', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const live = startRun(store, { cwd: directory, ptyId: 'pty-live' })
    const dead = startRun(store, { cwd: directory, providerSessionId: null, ptyId: 'pty-dead' })
    store.close()

    const recover = vi.fn(async (_store: LedgerStore, runs: readonly StewardRun[]) => {
      expect(runs.map((run) => run.id)).toEqual([dead.id])
      return []
    })
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      probeLive: completeProbe(['pty-live'])
    })
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover.mock.calls[0][1].map((run) => run.id)).not.toContain(live.id)
  })

  it('recovers every run, including one with an unknown pty, when the inventory is complete', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const unknown = startRun(store, { cwd: directory })
    store.close()

    const recover = vi.fn<RecoveryStep>(async () => [])
    await bootStewardLedger({ ledgerPath: path, recover, probeLive: completeProbe([]) })
    expect(recover.mock.calls[0][1].map((run) => run.id)).toEqual([unknown.id])
  })

  it('spawns nothing and records the plan when the daemon inventory is incomplete', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd: directory, providerSessionId: 'sess-1' })
    store.close()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recover = vi.fn(async () => [])
    const spawn = vi.fn(async () => 'pty-1')
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      spawn,
      probeLive: async () => ({ ids: new Set(), complete: false })
    })

    expect(recover).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(warn.mock.calls.some((call) => String(call[0]).includes('incomplete'))).toBe(true)
    // The plan is written down, so the next boot can tell the run was skipped, not lost.
    const events = openAt(path)
    const rows = events.listOpenRuns()
    events.close()
    expect(rows.map((row) => row.id)).toEqual([run.id])
    expect(rows[0].state).toBe('running')
  })

  it('leaves every run untouched on a host that cannot create a terminal', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd: directory })
    store.close()

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recover = vi.fn(async () => [])
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      probeLive: completeProbe([]),
      canSpawn: async () => false
    })
    expect(recover).not.toHaveBeenCalled()
    expect(readRuns(path).map((row) => row.state)).toEqual(['running'])
    expect(readRuns(path).map((row) => row.id)).toEqual([run.id])
  })

  it('treats a probe that throws as an incomplete inventory', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    startRun(store, { cwd: directory })
    store.close()

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recover = vi.fn(async () => [])
    const spawn = vi.fn(async () => 'pty-1')
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      spawn,
      probeLive: async () => {
        throw new Error('daemon unreachable')
      }
    })
    expect(recover).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('returns a run stuck in recovering to launching, where a claim can find it again', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd: directory, ptyId: 'pty-dead' })
    store.setRunState(run.id, 'recovering')
    store.close()

    await bootStewardLedger({
      ledgerPath: path,
      recover: async () => [],
      probeLive: completeProbe([])
    })
    expect(readRuns(path).map((row) => row.state)).toEqual(['launching'])
  })

  it('leaves a recovering run alone while its pty is still alive', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd: directory, ptyId: 'pty-live' })
    store.setRunState(run.id, 'recovering')
    store.close()

    await bootStewardLedger({
      ledgerPath: path,
      recover: async () => [],
      probeLive: completeProbe(['pty-live'])
    })
    expect(readRuns(path).map((row) => row.state)).toEqual(['recovering'])
  })

  it('sends only the run whose spawn failed to needs-human', async () => {
    const path = ledgerPath()
    const goodCwd = temporaryDirectory()
    const badCwd = temporaryDirectory()
    const store = openAt(path)
    const good = startRun(store, { cwd: goodCwd, ptyId: 'pty-good' })
    const bad = startRun(store, { cwd: badCwd, ptyId: 'pty-bad' })
    store.close()

    const spawn = vi.fn(async (_argv: string[], cwd: string) =>
      cwd === goodCwd ? 'pty-good-2' : null
    )
    await bootStewardLedger({
      ledgerPath: path,
      spawn,
      probeLive: completeProbe([])
    })

    const states = readRuns(path)
    expect(states.map((row) => row.id)).toEqual([good.id])
    // The run that came back is in flight again, under the session this recovery started.
    expect(states[0].state).toBe('running')
    expect(states[0].ptyId).toBe('pty-good-2')
    expect(readRunState(path, bad.id)).toBe('needs-human')
  })

  it('does not recover the same run again on the next boot', async () => {
    const path = ledgerPath()
    const cwd = temporaryDirectory()
    const store = openAt(path)
    startRun(store, { cwd, ptyId: 'pty-dead' })
    store.close()

    const spawn = vi.fn(async () => 'pty-new')
    await bootStewardLedger({ ledgerPath: path, spawn, probeLive: completeProbe([]) })
    expect(spawn).toHaveBeenCalledTimes(1)

    // A second start over the same ledger: the run now holds the session the first boot started,
    // so a daemon that still has it must leave the run alone instead of opening a second process.
    resetStewardBootForTests()
    await bootStewardLedger({ ledgerPath: path, spawn, probeLive: completeProbe(['pty-new']) })
    expect(spawn).toHaveBeenCalledTimes(1)

    // And when that session really is gone, the run is recoverable again, not stranded.
    resetStewardBootForTests()
    await bootStewardLedger({ ledgerPath: path, spawn, probeLive: completeProbe([]) })
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('does not block startup when the ledger cannot be opened', async () => {
    const directory = temporaryDirectory()
    const path = join(directory, 'ledger.db')
    mkdirSync(path)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(bootStewardLedger({ ledgerPath: path })).resolves.toBeUndefined()
    expect(error).toHaveBeenCalled()
    expect(getLedger()).toBeNull()
  })

  it('does not block startup when recovery itself fails', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    startRun(store, { cwd: directory })
    store.close()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      bootStewardLedger({
        ledgerPath: path,
        recover: async () => {
          throw new Error('recovery exploded')
        },
        probeLive: completeProbe([])
      })
    ).resolves.toBeUndefined()
    expect(error).toHaveBeenCalled()
    // The ledger stays installed: a failed recovery must not also stop launch recording.
    expect(getLedger()).not.toBeNull()
  })
})

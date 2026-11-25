import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SyncDatabase from '../sqlite/sync-database'
import {
  bootStewardLedger,
  recoverStewardRuns,
  resetStewardBootForTests,
  type RecoveryStep
} from './boot'
import { setStewardChangeNotifier } from './ledger/change-notifier'
import { getLedger, setLedger } from './ledger/ledger-singleton'
import { clearTransitionMarker, raiseTransitionMarker } from './ledger/ledger-transition'
import { LEDGER_SCHEMA_VERSION } from './ledger/schema'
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
  input: {
    cwd: string
    providerSessionId?: string | null
    ptyId?: string
    agentCommand?: string
    agentArgs?: string
  }
): StewardRun {
  return store.startRun({
    taskId: seedTask(store),
    agent: 'claude',
    agentCommand: input.agentCommand ?? 'claude',
    providerSessionId: input.providerSessionId ?? 'sess-1',
    launchCommand: 'claude --resume sess-1',
    agentArgs: input.agentArgs ?? '',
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

function eventsOf(path: string, runId: string): { kind: string; payload: string }[] {
  const db = new SyncDatabase(path)
  try {
    return db
      .prepare('SELECT kind, payload FROM steward_events WHERE runId = ? ORDER BY id ASC')
      .all(runId)
      .map((row) => ({ kind: String(row.kind), payload: String(row.payload) }))
  } finally {
    db.close()
  }
}

/** The payload of the run's last failure event, or null when it has none. */
function failedEventOf(path: string, runId: string): unknown {
  const failed = eventsOf(path, runId).filter((event) => event.kind === 'failed')
  return failed.length === 0 ? null : JSON.parse(failed.at(-1)!.payload)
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
  setStewardChangeNotifier(null)
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('bootStewardLedger', () => {
  it('gives every boot its own look, and only one look runs at a time', async () => {
    // §6.1 Ruling 2's recovery contract: a finished attempt never strands the next ownership (a
    // takeover whose provider was down recovers when it wins the lease again), while two attempts
    // in flight share one plan — the race the guard exists for is the overlap, not the rerun.
    const path = ledgerPath()
    const recover = vi.fn(async () => [])
    await bootStewardLedger({ ledgerPath: path, recover, probeLive: completeProbe([]) })
    await bootStewardLedger({ ledgerPath: path, recover, probeLive: completeProbe([]) })
    expect(recover).toHaveBeenCalledTimes(2)
    // Mutation: cache the settled promise forever → the second look never happens.
    // Mutation: no in-flight join → see 'never runs two recoveries at once'.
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

  it('recovers a run whose recorded session the daemon no longer has', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const dead = startRun(store, { cwd: directory, ptyId: 'pty-dead' })
    store.close()

    const recover = vi.fn<RecoveryStep>(async () => [])
    await bootStewardLedger({ ledgerPath: path, recover, probeLive: completeProbe([]) })
    expect(recover.mock.calls[0][1].map((run) => run.id)).toEqual([dead.id])
  })

  it('hands a run with no recorded session to a person instead of guessing', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const unknown = startRun(store, { cwd: directory })
    store.close()

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recover = vi.fn<RecoveryStep>(async () => [])
    await bootStewardLedger({ ledgerPath: path, recover, probeLive: completeProbe([]) })

    // Nothing was proven, so no recovery was planned at all — and the run is visible, not pending.
    expect(recover).not.toHaveBeenCalled()
    expect(readRunState(path, unknown.id)).toBe('needs-human')
    expect(readRuns(path)).toEqual([])
    expect(failedEventOf(path, unknown.id)).toMatchObject({ reason: 'liveness-unknown' })
  })

  it('tells the UI a run changed when boot hands one to a person', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    startRun(store, { cwd: directory })
    store.close()

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const changed = vi.fn()
    setStewardChangeNotifier(changed)
    await bootStewardLedger({
      ledgerPath: path,
      recover: vi.fn<RecoveryStep>(async () => []),
      probeLive: completeProbe([])
    })

    expect(changed).toHaveBeenCalledWith('run', undefined)
  })

  it('recovers a launching run whose session the daemon no longer has', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd: directory, ptyId: 'pty-dead' })
    store.setRunState(run.id, 'launching')
    store.close()

    const recover = vi.fn<RecoveryStep>(async () => [])
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      probeLive: completeProbe([])
    })
    // Proven dead, so it is recovered like any other — the state itself decides nothing.
    expect(recover.mock.calls[0][1].map((entry) => entry.id)).toEqual([run.id])
  })

  it('skips a launching run whose session is still live', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd: directory, ptyId: 'pty-live' })
    store.setRunState(run.id, 'launching')
    store.close()

    const recover = vi.fn(async () => [])
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      probeLive: completeProbe(['pty-live'])
    })
    expect(recover).not.toHaveBeenCalled()
    expect(readRunState(path, run.id)).toBe('launching')
  })

  it('hands a launching run with no recorded session to a person too', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd: directory })
    store.setRunState(run.id, 'launching')
    store.close()

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recover = vi.fn(async () => [])
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      probeLive: completeProbe([])
    })
    // `launching` is not evidence of anything: with no session on record, a person looks.
    expect(recover).not.toHaveBeenCalled()
    expect(readRunState(path, run.id)).toBe('needs-human')
    expect(failedEventOf(path, run.id)).toMatchObject({ reason: 'liveness-unknown' })
  })

  it('does not touch any run when the daemon inventory is incomplete', async () => {
    const path = ledgerPath()
    const directory = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd: directory, providerSessionId: 'sess-1' })
    store.close()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recover = vi.fn(async () => [])
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      probeLive: async () => ({ ids: new Set(), complete: false })
    })

    expect(recover).not.toHaveBeenCalled()
    // One line per boot, about the boot — not one event per run, which would grow the ledger every
    // start while the daemon is unreachable.
    const stewardWarnings = warn.mock.calls.filter((call) => String(call[0]).includes('[steward]'))
    expect(stewardWarnings).toHaveLength(1)
    expect(String(stewardWarnings[0][0])).toContain('incomplete')
    expect(eventsOf(path, run.id)).toEqual([])
    const rows = readRuns(path)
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
    const run = startRun(store, { cwd: directory })
    store.close()

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recover = vi.fn(async () => [])
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      probeLive: async () => {
        throw new Error('daemon unreachable')
      }
    })
    expect(recover).not.toHaveBeenCalled()
    // An inventory that could not be read means nothing was touched, not that every run is dead.
    expect(readRunState(path, run.id)).toBe('running')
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

  it('replays the recorded recipe as recorded, and records that the level was not enforced', async () => {
    const path = ledgerPath()
    const cwd = temporaryDirectory()
    const store = openAt(path)
    // The recipe was recorded with the bypass flag; the project has since been moved to restricted.
    // M1 replays the recipe anyway: the project level is derived, and overruling an explicit
    // `--dangerously-skip-permissions` would be recovery deciding on the user's behalf.
    store.upsertProject({
      id: 'project:r::/tmp/a',
      worktreeId: 'r::/tmp/a',
      kind: 'folder',
      permissionLevel: 'restricted'
    })
    const run = startRun(store, {
      cwd,
      ptyId: 'pty-dead',
      agentCommand: 'claude --dangerously-skip-permissions',
      agentArgs: '--dangerously-skip-permissions'
    })
    store.close()

    const spawn = vi.fn(async (_argv: string[], _cwd: string) => 'pty-new')
    await bootStewardLedger({ ledgerPath: path, spawn, probeLive: completeProbe([]) })

    expect(spawn.mock.calls[0][0]).toEqual([
      'claude',
      '--dangerously-skip-permissions',
      '--resume',
      'sess-1'
    ])
    const replays = eventsOf(path, run.id)
      .filter((event) => event.kind === 'recovery')
      .map((event) => JSON.parse(event.payload))
      .filter((payload) => payload.reason === 'permission-replayed')
    expect(replays).toHaveLength(1)
    expect(replays[0]).toMatchObject({ level: 'full', enforced: false })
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

  it('lets a new ownership recover after a skipped attempt (§6.1 Ruling 2 takeovers)', async () => {
    const path = ledgerPath()
    const cwd = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd, ptyId: 'pty-1' })
    const before = readRunState(path, run.id)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Ownership 1 (a desktop boot): the provider is down, so the recovery is skipped and the open
    // run is left exactly as it was.
    await recoverStewardRuns(store, {
      probeLive: async () => ({ ids: new Set(), complete: false })
    })
    expect(readRunState(path, run.id)).toBe(before)

    // Ownership 2 (a takeover after the provider returned): the plan is a state machine over the
    // open runs, so the new owner gets its own look — the skipped run recovers now.
    // Mutation: the once-per-process promise cache answers this instead of a fresh plan → no spawn.
    const spawn = vi.fn(async () => 'pty-2')
    await recoverStewardRuns(store, { spawn, probeLive: completeProbe([]) })
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(readRunState(path, run.id)).toBe('running')
    store.close()
    warn.mockRestore()
  })

  it('never runs two recoveries at once', async () => {
    const path = ledgerPath()
    const cwd = temporaryDirectory()
    const store = openAt(path)
    startRun(store, { cwd, ptyId: 'pty-1' })
    let releaseProbe = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve
    })
    const probeLive = vi.fn(async () => {
      await gate
      return { ids: new Set<string>(), complete: true }
    })
    const spawn = vi.fn(async () => 'pty-new')

    // Two owners in flight at once — the overlap the guard exists for: the second call joins the
    // first plan instead of starting a competing one. Mutation: drop the in-flight check → two plans.
    const first = recoverStewardRuns(store, { probeLive, spawn })
    const second = recoverStewardRuns(store, { probeLive, spawn })
    expect(second).toBe(first)
    releaseProbe()
    await Promise.all([first, second])
    expect(probeLive).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledTimes(1)
    store.close()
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

  it('does not recover again when the spawn could not name its session', async () => {
    const path = ledgerPath()
    const cwd = temporaryDirectory()
    const store = openAt(path)
    const run = startRun(store, { cwd, ptyId: 'pty-dead' })
    store.close()

    // The host started a process but could not say which session holds it.
    const spawn = vi.fn(async () => '')
    await bootStewardLedger({ ledgerPath: path, spawn, probeLive: completeProbe([]) })
    expect(spawn).toHaveBeenCalledTimes(1)
    // Empty is written back as empty; keeping `pty-dead` would make the next boot read a dead id.
    expect(readRunState(path, run.id)).toBe('running')
    expect(readRuns(path)[0].ptyId).toBe('')

    // Second boot: no evidence, so no second process; the run is closed for a person instead.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    resetStewardBootForTests()
    await bootStewardLedger({ ledgerPath: path, spawn, probeLive: completeProbe([]) })
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(readRunState(path, run.id)).toBe('needs-human')
    expect(failedEventOf(path, run.id)).toMatchObject({ reason: 'liveness-unknown' })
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
    // A session the daemon no longer lists: the run is recoverable, so the failing step is reached.
    startRun(store, { cwd: directory, ptyId: 'pty-dead' })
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

describe('boot during an upgrade', () => {
  it('never migrates a ledger whose drain point is not reached', async () => {
    // The pre-M4 boot opened the file and let the open migrate it — the stranding C-M4-19 exists to
    // prevent: a `verify` started before this build then cannot record its evidence. A v8 ledger with
    // a run still in flight must stay v8, and boot must continue without a ledger.
    // Mutation: give `openLedgerForBoot` back `openLedger` — the stamp becomes 9 and this fails.
    const path = ledgerPath()
    const seed = openLedger(path)
    const run = startRun(seed, { cwd: '/w/upgrade' })
    seed.close()
    expect(run.state).toBe('running')
    // The seed's own writes left the file at v9; put it back to the shape the previous build wrote.
    const downgrade = new SyncDatabase(path)
    try {
      downgrade.exec('PRAGMA user_version = 8')
    } finally {
      downgrade.close()
    }

    const recover = vi.fn(async () => [])
    await bootStewardLedger({ ledgerPath: path, recover, probeLive: completeProbe([]) })

    const db = new SyncDatabase(path)
    try {
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(8)
    } finally {
      db.close()
    }
    expect(getLedger()).toBeNull()
    expect(recover).not.toHaveBeenCalled()
  })

  it('migrates a drained v8 ledger and then boots normally', async () => {
    const path = ledgerPath()
    const seed = openLedger(path)
    seed.close()
    // A drained v8 ledger: the file the previous build left with nothing running.
    const db = new SyncDatabase(path)
    try {
      db.exec('PRAGMA user_version = 8')
    } finally {
      db.close()
    }
    await bootStewardLedger({
      ledgerPath: path,
      recover: async () => [],
      probeLive: completeProbe([])
    })
    const check = new SyncDatabase(path)
    try {
      // The current build's stamp, not a literal: every schema bump would otherwise re-fail here.
      expect(Number(check.prepare('PRAGMA user_version').get()?.user_version)).toBe(
        LEDGER_SCHEMA_VERSION
      )
    } finally {
      check.close()
    }
  })

  it('waits for a migration another process started', async () => {
    const path = ledgerPath()
    const seed = openLedger(path)
    seed.close()
    raiseTransitionMarker(path, 1)
    // Mutation: drop the `isMigrationInFlight` guard — boot would open (and here, migrate) the file
    // while the other process holds the barrier.
    await bootStewardLedger({
      ledgerPath: path,
      recover: async () => [],
      probeLive: completeProbe([])
    })
    expect(getLedger()).toBeNull()
    clearTransitionMarker(path)
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import type { PermissionLevel } from '../ledger/permission-level'
import type { LedgerStore } from '../ledger/store'
import { openLedger } from '../ledger/store'
import type { StewardRun } from '../ledger/types'
import { applyRecovery, ACCOUNT_CONTEXT_UNVERIFIED, type RecoveryAction } from './apply-recovery'
import { planRecovery, withoutResumeArgv } from './plan-recovery'

// The fixture cwd has to be real: planning refuses a cwd it cannot enter, so a hardcoded path
// would make every plan a needs-human action on hosts where it does not exist.
let workdir = ''

function run(over: Partial<StewardRun>): StewardRun {
  return {
    id: 'r1',
    taskId: 't1',
    agent: 'claude',
    // Empty means "the ledger never recorded a command"; agentArgs then drives argv.
    agentCommand: '',
    providerSessionId: 'sess-1',
    // A fresh launch records no --resume; recovery composes it from the recipe.
    launchCommand: 'claude --dangerously-skip-permissions',
    agentArgs: '--dangerously-skip-permissions',
    agentEnv: {},
    cwd: workdir,
    environmentId: workdir,
    // Pre-v4 shape: the ledger cannot say which pty held the run.
    ptyId: '',
    // Pre-v5 shape: no workspace was recorded either.
    worktreeId: '',
    state: 'running',
    startedAt: 1,
    endedAt: null,
    ...over
  }
}

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-recovery-'))
  temporaryDirectories.push(directory)
  return directory
}

function freshLedger(): { store: LedgerStore; path: string } {
  const path = join(temporaryDirectory(), 'ledger.db')
  const store = openLedger(path)
  openStores.push(store)
  return { store, path }
}

/** Read events straight from the file: a test that asks the store for them cannot catch a store that forgot to write them. */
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

function stateOf(path: string, runId: string): string {
  const db = new SyncDatabase(path)
  try {
    return String(
      db.prepare('SELECT state FROM steward_runs WHERE id = ?').get(runId)?.state ?? 'missing'
    )
  } finally {
    db.close()
  }
}

/**
 * The same store with one call replaced, so an error path the filesystem cannot produce on demand
 * (a ledger write that fails after the process started) is still reachable in a test.
 */
function storeWith(
  store: LedgerStore,
  patch: Partial<Record<keyof LedgerStore, unknown>>
): LedgerStore {
  return new Proxy(store, {
    get: (target, key) =>
      key in patch ? patch[key as keyof LedgerStore] : Reflect.get(target, key, target)
  })
}

/** One run row as the ledger would hold it after a real launch. */
function seedRun(
  store: LedgerStore,
  over: {
    id: string
    cwd: string
    sessionId?: string | null
    agentCommand?: string
    agentEnv?: Record<string, string>
    worktreeId?: string
  }
) {
  const project = store.upsertProject({
    id: 'p1',
    worktreeId: 'r::/tmp/a',
    kind: 'folder',
    permissionLevel: 'restricted'
  })
  const taskId =
    store.findTaskByGoal(project.id, '手动会话')?.id ??
    store.createTask({ id: 't1', projectId: project.id, goal: '手动会话', acceptance: '' }).id
  const { run: created } = store.startRun({
    id: over.id,
    taskId,
    agent: 'claude',
    // The realistic recipe: the command line carries the flags, agentArgs repeats them.
    agentCommand: over.agentCommand ?? "claude '--dangerously-skip-permissions'",
    providerSessionId: over.sessionId === undefined ? 'sess-1' : over.sessionId,
    launchCommand: 'claude --dangerously-skip-permissions',
    agentArgs: '--dangerously-skip-permissions',
    agentEnv: over.agentEnv ?? {},
    cwd: over.cwd,
    environmentId: over.cwd,
    ...(over.worktreeId === undefined ? {} : { worktreeId: over.worktreeId })
  })
  return created
}

beforeAll(() => {
  workdir = mkdtempSync(join(tmpdir(), 'steward-recovery-cwd-'))
})

afterAll(() => {
  rmSync(workdir, { recursive: true, force: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed by the test
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/**
 * Planning for a project at `level` now. The fixtures record a full-access recipe, and most of these
 * cases are about argv construction rather than permission, so they plan at `full` — the level the
 * recipe was recorded at — and keep the recorded flag. The downgrade cases pass their own level.
 */
function plan(runs: readonly StewardRun[], level: PermissionLevel = 'full'): RecoveryAction[] {
  return planRecovery(runs, () => level)
}

describe('planRecovery', () => {
  it('builds resume argv from the recorded recipe instead of replaying launchCommand', () => {
    const actions = plan([run({})])
    expect(actions).toEqual([
      {
        runId: 'r1',
        kind: 'resume',
        worktreeId: '',
        argv: ['claude', '--dangerously-skip-permissions', '--resume', 'sess-1'],
        cwd: workdir,
        env: {}
      }
    ])
  })

  it('tokenizes the recorded command into argv and does not append agentArgs twice', () => {
    const actions = plan([
      run({
        // The ledger records the whole command line; agentArgs holds the same flags again.
        agentCommand: "claude '--dangerously-skip-permissions'",
        agentArgs: "'--dangerously-skip-permissions'"
      })
    ])
    expect(actions[0]).toEqual({
      runId: 'r1',
      kind: 'resume',
      worktreeId: '',
      argv: ['claude', '--dangerously-skip-permissions', '--resume', 'sess-1'],
      cwd: workdir,
      env: {}
    })
  })

  it('keeps a recorded command with its own flags, not only its binary', () => {
    const actions = plan([
      run({ agentCommand: '/opt/claude/bin/claude --model opus', agentArgs: '--model opus' })
    ])
    expect(actions[0]).toMatchObject({
      kind: 'resume',
      argv: ['/opt/claude/bin/claude', '--model', 'opus', '--resume', 'sess-1']
    })
  })

  it('asks for a human when the recorded command cannot be tokenized', () => {
    const actions = plan([run({ agentCommand: "claude 'unclosed" })])
    expect(actions[0]).toMatchObject({ runId: 'r1', kind: 'needs-human' })
    if (actions[0].kind !== 'needs-human') {
      throw new Error(`expected a needs-human action, received ${actions[0].kind}`)
    }
    expect(actions[0].reason).toMatch(/^agent-command-unparseable/)
    expect(actions[0]).not.toHaveProperty('argv')
  })

  it('falls back to claude plus agentArgs when the run recorded no command', () => {
    const actions = plan([run({ agentCommand: '', agentArgs: '--model opus' })])
    expect(actions[0]).toMatchObject({
      argv: ['claude', '--model', 'opus', '--resume', 'sess-1']
    })
  })

  it('carries the recorded env overrides on the action', () => {
    const env = { ANTHROPIC_MODEL: 'opus', HTTPS_PROXY: 'http://proxy:3128' }
    const actions = plan([
      run({ agentEnv: env }),
      run({ id: 'r2', agentEnv: env, providerSessionId: null })
    ])
    expect(actions[0]).toMatchObject({ kind: 'resume', env })
    expect(actions[1]).toMatchObject({ kind: 'restart', env })
    if (actions[0].kind === 'needs-human') {
      throw new Error('expected a resume action')
    }
    // A copy, so a later mutation of one action cannot reach the run it came from.
    expect(actions[0].env).not.toBe(env)
  })

  it('carries the recorded workspace on both actions, empty when the run has none', () => {
    const actions = plan([
      run({ worktreeId: 'repo::/tmp/a' }),
      run({ id: 'r2', worktreeId: '', providerSessionId: null })
    ])
    expect(actions[0]).toMatchObject({ kind: 'resume', worktreeId: 'repo::/tmp/a' })
    expect(actions[1]).toMatchObject({ kind: 'restart', worktreeId: '' })
  })

  it('keeps a quoted argument with spaces intact as one argv entry', () => {
    const actions = plan([run({ agentArgs: '--append-system-prompt "a b" --verbose' })])
    expect(actions[0]).toMatchObject({
      kind: 'resume',
      argv: ['claude', '--append-system-prompt', 'a b', '--verbose', '--resume', 'sess-1']
    })
  })

  it('keeps single-quoted and backslash-escaped arguments intact', () => {
    const actions = plan([run({ agentArgs: "--add-dir '/Users/a b/docs' --model\\ opus" })])
    expect(actions[0]).toMatchObject({
      argv: ['claude', '--add-dir', '/Users/a b/docs', '--model opus', '--resume', 'sess-1']
    })
  })

  it('treats an empty agentArgs as no arguments at all', () => {
    const actions = plan([run({ agentArgs: '' })])
    expect(actions[0]).toMatchObject({ argv: ['claude', '--resume', 'sess-1'] })
  })

  it('asks for a human instead of silently dropping arguments it cannot tokenize', () => {
    const actions = plan([run({ agentArgs: '--append-system-prompt "unclosed' })])
    expect(actions[0]).toMatchObject({ runId: 'r1', kind: 'needs-human' })
    if (actions[0].kind !== 'needs-human') {
      throw new Error(`expected a needs-human action, received ${actions[0].kind}`)
    }
    expect(actions[0].reason).toMatch(/agent-args/)
    expect(actions[0]).not.toHaveProperty('argv')
  })

  it('strips resume args for a restart when there is no provider session', () => {
    const actions = plan([run({ providerSessionId: null })])
    expect(actions[0]).toMatchObject({
      runId: 'r1',
      kind: 'restart',
      reason: 'no-provider-session'
    })
    if (actions[0].kind === 'needs-human') {
      throw new Error('expected a restart action')
    }
    expect(actions[0].argv).toEqual(['claude', '--dangerously-skip-permissions'])
  })

  it('drops a --resume the recorded recipe carried into a restart', () => {
    const actions = plan([
      run({ providerSessionId: null, agentArgs: '--model opus --resume old-session --verbose' })
    ])
    expect(actions[0]).toMatchObject({
      kind: 'restart',
      argv: ['claude', '--model', 'opus', '--verbose']
    })
  })

  it('asks for a human when cwd no longer exists', () => {
    const actions = plan([run({ cwd: '/tmp/definitely-missing-steward' })])
    expect(actions[0]).toEqual({ runId: 'r1', kind: 'needs-human', reason: 'cwd-missing' })
  })

  it('never plans an action for a terminal run', () => {
    const actions = plan([
      run({ id: 'nh', state: 'needs-human' }),
      run({ id: 'arch', state: 'archived' }),
      run({ id: 'fin', state: 'finished' }),
      run({ id: 'fail', state: 'failed' })
    ])
    expect(actions).toEqual([])
  })

  it('plans one action per run, in input order', () => {
    const actions = plan([
      run({ id: 'a' }),
      run({ id: 'b', providerSessionId: null }),
      run({ id: 'c', cwd: '/tmp/definitely-missing-steward' })
    ])
    expect(actions.map((action) => [action.runId, action.kind])).toEqual([
      ['a', 'resume'],
      ['b', 'restart'],
      ['c', 'needs-human']
    ])
  })
})

describe('recovery obeys the permission level in force now', () => {
  it('strips the recorded bypass flag when the project is no longer full access', () => {
    const actions = plan([run({})], 'restricted')

    expect(actions[0]).toMatchObject({
      kind: 'resume',
      // The flag the recipe carried is gone; nothing was added in its place.
      argv: ['claude', '--resume', 'sess-1'],
      permissionDowngrade: {
        recorded: 'full',
        effective: 'restricted',
        removed: ['--dangerously-skip-permissions']
      }
    })
  })

  it('downgrades a full recipe to standard as well', () => {
    const actions = plan([run({})], 'standard')
    expect(actions[0]).toMatchObject({
      kind: 'resume',
      argv: ['claude', '--resume', 'sess-1'],
      permissionDowngrade: { recorded: 'full', effective: 'standard' }
    })
  })

  it('strips the flag from a restart too, keeping the rest of the recipe', () => {
    const actions = plan(
      [
        run({
          providerSessionId: null,
          agentCommand: '',
          agentArgs: '--model opus --dangerously-skip-permissions'
        })
      ],
      'restricted'
    )
    expect(actions[0]).toMatchObject({
      kind: 'restart',
      argv: ['claude', '--model', 'opus'],
      permissionDowngrade: { effective: 'restricted' }
    })
  })

  it('replays the bypass flag untouched while the project is still full access', () => {
    const actions = plan([run({})], 'full')
    expect(actions[0]).toMatchObject({
      argv: ['claude', '--dangerously-skip-permissions', '--resume', 'sess-1']
    })
    expect(actions[0]).not.toHaveProperty('permissionDowngrade')
  })

  it('never upgrades a restricted recipe because the project is full access now', () => {
    const actions = plan(
      [run({ agentCommand: 'claude --model opus', agentArgs: '--model opus' })],
      'full'
    )
    expect(actions[0]).toMatchObject({ argv: ['claude', '--model', 'opus', '--resume', 'sess-1'] })
    // Recovery may strip a recorded bypass; it may not invent one, so "full now" changes nothing
    // about a recipe that never had the flag.
    expect(actions[0]).not.toHaveProperty('permissionDowngrade')
  })

  it('leaves a recipe alone when the recorded and current levels agree', () => {
    const restricted = plan([run({ agentCommand: 'claude', agentArgs: '' })], 'restricted')
    expect(restricted[0]).toEqual({
      runId: 'r1',
      kind: 'resume',
      worktreeId: '',
      argv: ['claude', '--resume', 'sess-1'],
      cwd: workdir,
      env: {}
    })
  })
})

describe('withoutResumeArgv', () => {
  it('removes a trailing resume pair', () => {
    expect(withoutResumeArgv(['claude', '--model', 'opus', '--resume', 'sess-1'])).toEqual({
      argv: ['claude', '--model', 'opus'],
      removed: 1
    })
  })

  it('removes resume pairs from the middle of argv', () => {
    expect(withoutResumeArgv(['claude', '--resume', 'sess-1', '--verbose'])).toEqual({
      argv: ['claude', '--verbose'],
      removed: 1
    })
  })

  it('removes every occurrence', () => {
    expect(
      withoutResumeArgv(['claude', '--resume', 'a', '--model', 'opus', '--resume', 'b'])
    ).toEqual({ argv: ['claude', '--model', 'opus'], removed: 2 })
  })

  it('removes a dangling flag with no value', () => {
    expect(withoutResumeArgv(['claude', '--verbose', '--resume'])).toEqual({
      argv: ['claude', '--verbose'],
      removed: 1
    })
  })

  it('removes the joined --resume=<id> form, which carries its own value', () => {
    expect(withoutResumeArgv(['claude', '--resume=sess-1', '--verbose'])).toEqual({
      argv: ['claude', '--verbose'],
      removed: 1
    })
    expect(withoutResumeArgv(['claude', '--model', 'opus', '--resume=sess-1'])).toEqual({
      argv: ['claude', '--model', 'opus'],
      removed: 1
    })
  })

  it('removes both spellings in one vector', () => {
    expect(withoutResumeArgv(['claude', '--resume=a', '--model', 'opus', '--resume', 'b'])).toEqual(
      { argv: ['claude', '--model', 'opus'], removed: 2 }
    )
  })

  it('leaves the short aliases alone', () => {
    // `-r` and `-c` are deliberately out of scope: recovery must not guess that they mean a resume.
    expect(withoutResumeArgv(['claude', '-r', 'sess-1', '-c'])).toBeNull()
  })

  it('returns null when there is nothing to remove', () => {
    expect(withoutResumeArgv(['claude', '--model', 'opus'])).toBeNull()
  })
})

describe('applyRecovery', () => {
  it('spawns at the level in force now and records the downgrade as its own event', async () => {
    const { store, path } = freshLedger()
    // Seeded exactly as a real launch records it: a full-access recipe under a project the user has
    // since moved to `restricted`.
    const seeded = seedRun(store, { id: 'r1', cwd: temporaryDirectory() })
    const spawn = vi.fn(async (_argv: string[], _cwd: string) => 'pty-1')

    const outcomes = await applyRecovery(store, plan([seeded], 'restricted'), spawn)

    expect(outcomes[0].ok).toBe(true)
    expect(spawn.mock.calls[0][0]).toEqual(['claude', '--resume', 'sess-1'])
    const downgrades = eventsOf(path, 'r1')
      .filter((event) => event.kind === 'recovery')
      .map((event) => JSON.parse(event.payload))
      .filter((payload) => payload.reason === 'permission-downgrade')
    expect(downgrades).toHaveLength(1)
    expect(downgrades[0]).toMatchObject({
      recordedLevel: 'full',
      effectiveLevel: 'restricted',
      removedFlags: ['--dangerously-skip-permissions']
    })
  })

  it('resumes a run, claims it first and records the attempt', async () => {
    const { store, path } = freshLedger()
    const seeded = seedRun(store, { id: 'r1', cwd: temporaryDirectory() })
    const spawn = vi.fn(async () => 'pty-1')

    const outcomes = await applyRecovery(store, plan([seeded]), spawn)

    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].runId).toBe('r1')
    expect(outcomes[0].ok).toBe(true)
    // The account caveat lives in the ledger record now; the outcome text no longer repeats it.
    expect(outcomes[0].detail).not.toContain(ACCOUNT_CONTEXT_UNVERIFIED)
    expect(spawn).toHaveBeenCalledTimes(1)
    const recovery = eventsOf(path, 'r1')
      .filter((event) => event.kind === 'recovery')
      .map((event) => JSON.parse(event.payload))
    expect(recovery).toContainEqual(expect.objectContaining({ accountContext: 'unverified' }))
    // The run is running again, under the session this attempt started.
    expect(stateOf(path, 'r1')).toBe('running')
    expect(recovery).toContainEqual(
      expect.objectContaining({ reason: 'recovered', ptyId: 'pty-1' })
    )
    expect(store.listOpenRuns()[0].ptyId).toBe('pty-1')
  })

  it('hands the recorded env and workspace to spawn', async () => {
    const { store, path } = freshLedger()
    const env = { ANTHROPIC_MODEL: 'opus' }
    const seeded = seedRun(store, {
      id: 'r1',
      cwd: temporaryDirectory(),
      agentEnv: env,
      worktreeId: 'repo::/tmp/a'
    })
    const spawn = vi.fn(async () => 'pty-1')

    const outcomes = await applyRecovery(store, plan([seeded]), spawn)

    expect(spawn).toHaveBeenCalledWith(expect.any(Array), expect.any(String), env, 'repo::/tmp/a')
    expect(outcomes[0].ok).toBe(true)
    expect(outcomes[0].detail).not.toContain(ACCOUNT_CONTEXT_UNVERIFIED)
    // The workspace came from the run, so the outcome must not excuse itself for lacking one.
    expect(outcomes[0].detail).not.toContain('workspace-unbound')
    expect(
      eventsOf(path, 'r1')
        .map((event) => JSON.parse(event.payload))
        .some((payload) => payload.env?.ANTHROPIC_MODEL === 'opus')
    ).toBe(true)
  })

  it('says the workspace is unbound when the run never recorded one', async () => {
    const { store } = freshLedger()
    const seeded = seedRun(store, { id: 'r1', cwd: temporaryDirectory() })
    const spawn = vi.fn(async () => '')

    const outcomes = await applyRecovery(store, plan([seeded]), spawn)

    expect(spawn).toHaveBeenCalledWith(expect.any(Array), expect.any(String), {}, '')
    expect(outcomes[0].ok).toBe(true)
    // An unnamed session is still a started one, and the text says both.
    expect(outcomes[0].detail).toContain('pty-unnamed')
    expect(outcomes[0].detail).toContain('workspace-unbound')
  })

  it('marks the run needs-human and writes a failure event when spawn fails', async () => {
    const { store, path } = freshLedger()
    const seeded = seedRun(store, { id: 'r1', cwd: temporaryDirectory() })
    const spawn = vi.fn(async () => null)

    const outcomes = await applyRecovery(store, plan([seeded]), spawn)

    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].runId).toBe('r1')
    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[0].detail).toMatch(/needs-human/)
    expect(stateOf(path, 'r1')).toBe('needs-human')
    const failed = eventsOf(path, 'r1').filter((event) => event.kind === 'failed')
    expect(failed).toHaveLength(1)
    const payload = JSON.parse(failed[0].payload)
    expect(payload.reason).toBe('resume-failed')
    expect(payload.attemptId).toEqual(expect.any(String))
    expect(store.listOpenRuns()).toEqual([])
  })

  it('falls back to a resume-less restart before giving up on a failed resume', async () => {
    const { store, path } = freshLedger()
    const seeded = seedRun(store, { id: 'r1', cwd: temporaryDirectory() })
    const calls: string[][] = []
    const spawn = vi.fn(async (argv: string[]) => {
      calls.push(argv)
      return argv.includes('--resume') ? null : 'pty-1'
    })

    const outcomes = await applyRecovery(store, plan([seeded]), spawn)

    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('--resume')
    expect(calls[1]).not.toContain('--resume')
    expect(outcomes[0]).toMatchObject({ ok: true })
    expect(outcomes[0].detail).toContain('restart')
    const recovery = eventsOf(path, 'r1')
      .filter((event) => event.kind === 'recovery')
      .map((event) => JSON.parse(event.payload))
    expect(recovery).toContainEqual(expect.objectContaining({ fallback: true }))
    // A run that came back on the restart is open, not needs-human.
    expect(stateOf(path, 'r1')).not.toBe('needs-human')
    expect(store.listOpenRuns().map((open) => open.id)).toEqual(['r1'])
  })

  it('does not spawn a run that is already needs-human', async () => {
    const { store } = freshLedger()
    const spawn = vi.fn(async () => 'pty-1')
    const actions: RecoveryAction[] = [{ runId: 'r1', kind: 'needs-human', reason: 'cwd-missing' }]

    const outcomes = await applyRecovery(store, actions, spawn)

    expect(spawn).not.toHaveBeenCalled()
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ runId: 'r1', ok: false })
    expect(outcomes[0].detail).toContain('cwd-missing')
  })

  it('writes a recovery event and returns outcomes in input order', async () => {
    const { store, path } = freshLedger()
    const cwd = temporaryDirectory()
    const first = seedRun(store, { id: 'r1', cwd })
    const second = seedRun(store, { id: 'r2', cwd, sessionId: 'sess-2' })
    const spawn = vi.fn(async (argv: string[]) => (argv.includes('sess-1') ? 'pty-1' : null))

    const outcomes = await applyRecovery(
      store,
      [
        {
          runId: 'r1',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'sess-1'],
          cwd,
          env: {}
        },
        {
          runId: 'r2',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'sess-2'],
          cwd,
          env: {}
        }
      ],
      spawn
    )

    expect(first.id).toBe('r1')
    expect(second.id).toBe('r2')
    expect(outcomes.map((outcome) => [outcome.runId, outcome.ok])).toEqual([
      ['r1', true],
      ['r2', false]
    ])
    const firstRecovery = eventsOf(path, 'r1').filter((event) => event.kind === 'recovery')
    expect(firstRecovery.map((event) => JSON.parse(event.payload))).toContainEqual(
      expect.objectContaining({ argv: ['claude', '--resume', 'sess-1'] })
    )
    expect(stateOf(path, 'r1')).not.toBe('needs-human')
    expect(stateOf(path, 'r2')).toBe('needs-human')
  })

  it('keeps going after a spawn throws, so one failure cannot strand the rest', async () => {
    const { store, path } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    seedRun(store, { id: 'r2', cwd, sessionId: 'sess-2' })
    const spawn = vi.fn(async (argv: string[]) => {
      if (argv.includes('sess-2')) {
        return 'pty-2'
      }
      // Both the resume and its restart fallback blow up for r1.
      throw new Error('pty factory exploded')
    })

    const outcomes = await applyRecovery(
      store,
      [
        {
          runId: 'r1',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'sess-1'],
          cwd,
          env: {}
        },
        {
          runId: 'r2',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'sess-2'],
          cwd,
          env: {}
        }
      ],
      spawn
    )

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([false, true])
    expect(outcomes[0].detail).toContain('pty factory exploded')
    expect(stateOf(path, 'r1')).toBe('needs-human')
    expect(stateOf(path, 'r2')).not.toBe('needs-human')
  })

  it('executes an action for an unknown run without spawning', async () => {
    const { store } = freshLedger()
    const spawn = vi.fn(async () => 'pty-1')
    const outcomes = await applyRecovery(
      store,
      [
        {
          runId: 'missing',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'x'],
          cwd: workdir,
          env: {}
        }
      ],
      spawn
    )
    expect(spawn).not.toHaveBeenCalled()
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].runId).toBe('missing')
    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[0].detail).toContain('recovering-not-marked')
  })

  it('runs a run at most once even if the plan lists it twice', async () => {
    const { store } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    const spawn = vi.fn(async () => 'pty-1')
    const action: RecoveryAction = {
      runId: 'r1',
      kind: 'resume',
      worktreeId: '',
      argv: ['claude', '--resume', 'sess-1'],
      cwd,
      env: {}
    }
    const outcomes = await applyRecovery(store, [action, action], spawn)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, false])
    expect(outcomes[1].detail).toContain('duplicate-action')
  })

  it('never spawns a run the ledger holds in a terminal state', async () => {
    const { store, path } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    store.finishRun('r1', 'needs-human')
    const spawn = vi.fn(async () => 'pty-1')

    const outcomes = await applyRecovery(
      store,
      [
        {
          runId: 'r1',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'sess-1'],
          cwd,
          env: {}
        }
      ],
      spawn
    )

    expect(spawn).not.toHaveBeenCalled()
    expect(outcomes[0].ok).toBe(false)
    expect(stateOf(path, 'r1')).toBe('needs-human')
  })

  it('still restarts once when the resume spawn itself throws', async () => {
    const { store } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    const calls: string[][] = []
    const spawn = vi.fn(async (argv: string[]) => {
      calls.push(argv)
      if (argv.includes('--resume')) {
        throw new Error('resume rejected')
      }
      return 'pty-1'
    })

    const outcomes = await applyRecovery(
      store,
      [
        {
          runId: 'r1',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'sess-1'],
          cwd,
          env: {}
        }
      ],
      spawn
    )

    expect(calls).toHaveLength(2)
    expect(outcomes[0].ok).toBe(true)
    expect(outcomes[0].detail).toContain('resume rejected')
  })

  it('closes a needs-human action in the ledger so the next plan never lists it again', async () => {
    const { store, path } = freshLedger()
    const missing = '/tmp/definitely-missing-steward'
    const seeded = seedRun(store, { id: 'r1', cwd: missing })
    const spawn = vi.fn(async () => 'pty-1')

    const outcomes = await applyRecovery(store, plan([{ ...seeded, cwd: missing }]), spawn)

    expect(outcomes[0].ok).toBe(false)
    expect(stateOf(path, 'r1')).toBe('needs-human')
    expect(store.listOpenRuns()).toEqual([])
    expect(plan(store.listOpenRuns())).toEqual([])
  })

  it('reports a terminal ledger state set between planning and applying without spawning', async () => {
    const { store } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    const actions = plan([run({ cwd, environmentId: cwd })])
    expect(actions[0]).toMatchObject({ runId: 'r1', kind: 'resume' })
    store.finishRun('r1', 'finished')
    const spawn = vi.fn(async () => 'pty-1')

    const outcomes = await applyRecovery(store, actions, spawn)

    expect(spawn).not.toHaveBeenCalled()
    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[0].detail).toContain('recovering-not-marked')
  })

  it('closes the run for a person when the write-back fails, instead of reporting success', async () => {
    const { store, path } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    const broken = storeWith(store, {
      reattachRun: () => {
        throw new Error('disk full')
      }
    })
    const spawn = vi.fn(async () => 'pty-1')

    const outcomes = await applyRecovery(
      broken,
      [
        {
          runId: 'r1',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'sess-1'],
          cwd,
          env: {}
        }
      ],
      spawn
    )

    expect(spawn).toHaveBeenCalledTimes(1)
    // A live process with a ledger that still says "recovering over a dead session" is exactly what
    // the next boot would recover again. The run must be visibly closed instead.
    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[0].detail).toContain('reattach-failed')
    expect(outcomes[0].detail).toContain('disk full')
    expect(stateOf(path, 'r1')).toBe('needs-human')
    const failed = eventsOf(path, 'r1').filter((event) => event.kind === 'failed')
    expect(JSON.parse(failed.at(-1)?.payload ?? '{}')).toMatchObject({
      reason: 'reattach-failed'
    })
    expect(store.listOpenRuns()).toEqual([])
  })

  it('reports ledger-not-marked when the needs-human write fails, without throwing', async () => {
    const { store } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    const broken = storeWith(store, {
      finishRun: () => {
        throw new Error('ledger is locked')
      }
    })
    const spawn = vi.fn(async () => null)

    const outcomes = await applyRecovery(
      broken,
      [
        {
          runId: 'r1',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'sess-1'],
          cwd,
          env: {}
        }
      ],
      spawn
    )

    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[0].detail).toContain('ledger-not-marked')
    expect(outcomes[0].detail).toContain('ledger is locked')
  })

  it('reports ledger-unreadable when the claim itself fails, without spawning', async () => {
    const { store } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    const broken = storeWith(store, {
      claimRun: () => {
        throw new Error('steward_ledger_closed')
      }
    })
    const spawn = vi.fn(async () => 'pty-1')

    const outcomes = await applyRecovery(
      broken,
      [
        {
          runId: 'r1',
          kind: 'resume',
          worktreeId: '',
          argv: ['claude', '--resume', 'sess-1'],
          cwd,
          env: {}
        }
      ],
      spawn
    )

    expect(spawn).not.toHaveBeenCalled()
    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[0].detail).toContain('ledger-unreadable')
    expect(outcomes[0].detail).toContain('steward_ledger_closed')
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import type { LedgerStore } from '../ledger/store'
import { openLedger } from '../ledger/store'
import type { StewardRun } from '../ledger/types'
import { applyRecovery, ACCOUNT_CONTEXT_UNVERIFIED, type RecoveryAction } from './apply-recovery'
import { planRecovery } from './plan-recovery'

// The fixture cwd has to be real: planning refuses a cwd it cannot enter, so a hardcoded path
// would make every plan a needs-human action on hosts where it does not exist.
let workdir = ''

function run(over: Partial<StewardRun>): StewardRun {
  return {
    id: 'r1',
    taskId: 't1',
    agent: 'claude',
    providerSessionId: 'sess-1',
    // A fresh launch records no --resume; recovery composes it from the recipe.
    launchCommand: 'claude --dangerously-skip-permissions',
    agentArgs: '--dangerously-skip-permissions',
    agentEnv: {},
    cwd: workdir,
    environmentId: workdir,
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

/** One run row as the ledger would hold it after a real launch. */
function seedRun(store: LedgerStore, over: { id: string; cwd: string; sessionId?: string | null }) {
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
    providerSessionId: over.sessionId === undefined ? 'sess-1' : over.sessionId,
    launchCommand: 'claude --dangerously-skip-permissions',
    agentArgs: '--dangerously-skip-permissions',
    cwd: over.cwd,
    environmentId: over.cwd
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

describe('planRecovery', () => {
  it('builds resume argv from the recorded recipe instead of replaying launchCommand', () => {
    const actions = planRecovery([run({})])
    expect(actions).toEqual([
      {
        runId: 'r1',
        kind: 'resume',
        argv: ['claude', '--dangerously-skip-permissions', '--resume', 'sess-1'],
        cwd: workdir
      }
    ])
  })

  it('keeps a quoted argument with spaces intact as one argv entry', () => {
    const actions = planRecovery([run({ agentArgs: '--append-system-prompt "a b" --verbose' })])
    expect(actions[0]).toMatchObject({
      kind: 'resume',
      argv: ['claude', '--append-system-prompt', 'a b', '--verbose', '--resume', 'sess-1']
    })
  })

  it('keeps single-quoted and backslash-escaped arguments intact', () => {
    const actions = planRecovery([run({ agentArgs: "--add-dir '/Users/a b/docs' --model\\ opus" })])
    expect(actions[0]).toMatchObject({
      argv: ['claude', '--add-dir', '/Users/a b/docs', '--model opus', '--resume', 'sess-1']
    })
  })

  it('treats an empty agentArgs as no arguments at all', () => {
    const actions = planRecovery([run({ agentArgs: '' })])
    expect(actions[0]).toMatchObject({ argv: ['claude', '--resume', 'sess-1'] })
  })

  it('asks for a human instead of silently dropping arguments it cannot tokenize', () => {
    const actions = planRecovery([run({ agentArgs: '--append-system-prompt "unclosed' })])
    expect(actions[0]).toMatchObject({ runId: 'r1', kind: 'needs-human' })
    if (actions[0].kind !== 'needs-human') {
      throw new Error(`expected a needs-human action, received ${actions[0].kind}`)
    }
    expect(actions[0].reason).toMatch(/agent-args/)
    expect(actions[0]).not.toHaveProperty('argv')
  })

  it('strips resume args for a restart when there is no provider session', () => {
    const actions = planRecovery([run({ providerSessionId: null })])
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

  it('asks for a human when cwd no longer exists', () => {
    const actions = planRecovery([run({ cwd: '/tmp/definitely-missing-steward' })])
    expect(actions[0]).toEqual({ runId: 'r1', kind: 'needs-human', reason: 'cwd-missing' })
  })

  it('never plans an action for a terminal run', () => {
    const actions = planRecovery([
      run({ id: 'nh', state: 'needs-human' }),
      run({ id: 'arch', state: 'archived' }),
      run({ id: 'fin', state: 'finished' }),
      run({ id: 'fail', state: 'failed' })
    ])
    expect(actions).toEqual([])
  })

  it('plans one action per run, in input order', () => {
    const actions = planRecovery([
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

describe('applyRecovery', () => {
  it('resumes a run, marks it recovering first and records the attempt', async () => {
    const { store, path } = freshLedger()
    const seeded = seedRun(store, { id: 'r1', cwd: temporaryDirectory() })
    const spawn = vi.fn(async () => true)

    const outcomes = await applyRecovery(store, planRecovery([{ ...seeded }]), spawn)

    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].runId).toBe('r1')
    expect(outcomes[0].ok).toBe(true)
    expect(outcomes[0].detail).toContain(ACCOUNT_CONTEXT_UNVERIFIED)
    expect(spawn).toHaveBeenCalledTimes(1)
    const recovery = eventsOf(path, 'r1').filter((event) => event.kind === 'recovery')
    // One from setRunState (the attempt opened) and one from the successful spawn.
    expect(recovery.length).toBeGreaterThanOrEqual(2)
    expect(recovery.map((event) => JSON.parse(event.payload))).toContainEqual(
      expect.objectContaining({ accountContext: 'unverified' })
    )
  })

  it('marks the run needs-human and writes a failure event when spawn fails', async () => {
    const { store, path } = freshLedger()
    const seeded = seedRun(store, { id: 'r1', cwd: temporaryDirectory() })
    const spawn = vi.fn(async () => false)

    const outcomes = await applyRecovery(store, planRecovery([seeded]), spawn)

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
      return !argv.includes('--resume')
    })

    const outcomes = await applyRecovery(store, planRecovery([seeded]), spawn)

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
    const spawn = vi.fn(async () => true)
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
    const spawn = vi.fn(async (argv: string[]) => argv.includes('sess-1'))

    const outcomes = await applyRecovery(
      store,
      [
        { runId: 'r1', kind: 'resume', argv: ['claude', '--resume', 'sess-1'], cwd },
        { runId: 'r2', kind: 'resume', argv: ['claude', '--resume', 'sess-2'], cwd }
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
        return true
      }
      // Both the resume and its restart fallback blow up for r1.
      throw new Error('pty factory exploded')
    })

    const outcomes = await applyRecovery(
      store,
      [
        { runId: 'r1', kind: 'resume', argv: ['claude', '--resume', 'sess-1'], cwd },
        { runId: 'r2', kind: 'resume', argv: ['claude', '--resume', 'sess-2'], cwd }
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
    const spawn = vi.fn(async () => true)
    const outcomes = await applyRecovery(
      store,
      [{ runId: 'missing', kind: 'resume', argv: ['claude', '--resume', 'x'], cwd: workdir }],
      spawn
    )
    expect(spawn).not.toHaveBeenCalled()
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].runId).toBe('missing')
    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[0].detail).toContain('not-open')
  })

  it('runs a run at most once even if the plan lists it twice', async () => {
    const { store } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    const spawn = vi.fn(async () => true)
    const action: RecoveryAction = {
      runId: 'r1',
      kind: 'resume',
      argv: ['claude', '--resume', 'sess-1'],
      cwd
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
    const spawn = vi.fn(async () => true)

    const outcomes = await applyRecovery(
      store,
      [{ runId: 'r1', kind: 'resume', argv: ['claude', '--resume', 'sess-1'], cwd }],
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
      return true
    })

    const outcomes = await applyRecovery(
      store,
      [{ runId: 'r1', kind: 'resume', argv: ['claude', '--resume', 'sess-1'], cwd }],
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
    const spawn = vi.fn(async () => true)

    const outcomes = await applyRecovery(store, planRecovery([{ ...seeded, cwd: missing }]), spawn)

    expect(outcomes[0].ok).toBe(false)
    expect(stateOf(path, 'r1')).toBe('needs-human')
    expect(store.listOpenRuns()).toEqual([])
    expect(planRecovery(store.listOpenRuns())).toEqual([])
  })

  it('reports a terminal ledger state set between planning and applying without spawning', async () => {
    const { store } = freshLedger()
    const cwd = temporaryDirectory()
    seedRun(store, { id: 'r1', cwd })
    const actions = planRecovery([run({ cwd, environmentId: cwd })])
    expect(actions[0]).toMatchObject({ runId: 'r1', kind: 'resume' })
    store.finishRun('r1', 'finished')
    const spawn = vi.fn(async () => true)

    const outcomes = await applyRecovery(store, actions, spawn)

    expect(spawn).not.toHaveBeenCalled()
    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[0].detail).toContain('not-open')
  })
})

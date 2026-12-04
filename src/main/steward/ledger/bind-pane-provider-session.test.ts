import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rememberPaneKeyForPty } from '../../ipc/pty/pane/key-state'
import {
  bindPaneProviderSession,
  resetPaneProviderSessionBindingsForTests,
  type PaneProviderSessionFacts
} from './bind-pane-provider-session'
import { setLedger } from './ledger-singleton'
import { planRecovery } from '../recovery/plan-recovery'
import { openLedger, type LedgerStore } from './store'
import type { StewardRun } from './types'

const PANE = 'tab-1:0f0f0f0f-1111-4111-8111-111111111111'
const OTHER_PANE = 'tab-1:22222222-2222-4222-8222-222222222222'

const openStores: LedgerStore[] = []

/** A ledger in a temporary directory plus a real cwd, which `planRecovery` insists on. */
function temporaryStore(): { store: LedgerStore; cwd: string } {
  const directory = mkdtempSync(join(tmpdir(), 'steward-bind-session-'))
  const cwd = join(directory, 'workspace')
  mkdirSync(cwd)
  const store = openLedger(join(directory, 'ledger.db'))
  openStores.push(store)
  setLedger(store)
  return { store, cwd }
}

/** One launch as the ledger holds it: a fresh claude launch, recorded before it has a session. */
function launch(store: LedgerStore, cwd: string, ptyId: string): StewardRun {
  store.upsertProject({
    id: 'p1',
    worktreeId: 'r::/w',
    kind: 'folder',
    permissionLevel: 'standard'
  })
  if (!store.findTaskByGoal('p1', '手动会话')) {
    store.createTask({ id: 't1', projectId: 'p1', goal: '手动会话', acceptance: '' })
  }
  return store.startRun({
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    agentCommand: 'claude',
    agentArgs: '',
    agentEnv: {},
    cwd,
    environmentId: cwd,
    worktreeId: 'r::/w',
    ptyId
  }).run
}

const facts = (over: Partial<PaneProviderSessionFacts> = {}): PaneProviderSessionFacts => ({
  paneKey: PANE,
  providerSession: { id: 'sess-1' },
  ...over
})

/** The session a run carries now; the ledger is the only thing bindPaneProviderSession writes. */
function sessionOf(store: LedgerStore, runId: string): string | null {
  return store.getRun(runId)?.providerSessionId ?? null
}

afterEach(() => {
  vi.restoreAllMocks()
  setLedger(null)
  resetPaneProviderSessionBindingsForTests()
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed by the test
    }
  }
})

describe('bindPaneProviderSession', () => {
  it("binds the session a hook names to the run that holds the pane's terminal", () => {
    const { store, cwd } = temporaryStore()
    const run = launch(store, cwd, 'pty-1')
    rememberPaneKeyForPty('pty-1', PANE)

    bindPaneProviderSession(facts())

    expect(sessionOf(store, run.id)).toBe('sess-1')
  })

  it('leaves a run that already has a session alone', () => {
    const { store, cwd } = temporaryStore()
    const run = launch(store, cwd, 'pty-1')
    store.bindProviderSession(run.id, 'sess-first')
    rememberPaneKeyForPty('pty-1', PANE)

    bindPaneProviderSession(facts({ providerSession: { id: 'sess-second' } }))

    // The first session a run took is its identity: rewriting it would resume someone else's turn.
    expect(sessionOf(store, run.id)).toBe('sess-first')
  })

  it('ignores a session reported for a remote execution host', () => {
    const { store, cwd } = temporaryStore()
    const run = launch(store, cwd, 'pty-1')
    rememberPaneKeyForPty('pty-1', PANE)

    bindPaneProviderSession(facts({ connectionId: 'conn-1' }))

    expect(sessionOf(store, run.id)).toBeNull()
  })

  it('ignores a subagent hook, whose id names the parent session', () => {
    const { store, cwd } = temporaryStore()
    const run = launch(store, cwd, 'pty-1')
    rememberPaneKeyForPty('pty-1', PANE)

    bindPaneProviderSession(facts({ toolAgentId: 'agent-abc' }))

    expect(sessionOf(store, run.id)).toBeNull()
  })

  it('ignores an event that names no session', () => {
    const { store, cwd } = temporaryStore()
    const run = launch(store, cwd, 'pty-1')
    rememberPaneKeyForPty('pty-1', PANE)

    bindPaneProviderSession(facts({ providerSession: null }))
    bindPaneProviderSession(facts({ providerSession: undefined }))
    bindPaneProviderSession(facts({ providerSession: { id: '' } }))

    expect(sessionOf(store, run.id)).toBeNull()
  })

  it('ignores a pane whose terminal is not this run', () => {
    const { store, cwd } = temporaryStore()
    const run = launch(store, cwd, 'pty-1')
    rememberPaneKeyForPty('pty-1', PANE)
    rememberPaneKeyForPty('pty-2', OTHER_PANE)

    // The other pane holds a shell, and a pane that never spawned anything has no pty at all.
    bindPaneProviderSession(facts({ paneKey: OTHER_PANE }))
    bindPaneProviderSession(facts({ paneKey: 'tab-1:33333333-3333-4333-8333-333333333333' }))

    expect(sessionOf(store, run.id)).toBeNull()
  })

  it('binds a run that appears after an earlier hook found none', () => {
    const { store, cwd } = temporaryStore()
    rememberPaneKeyForPty('pty-1', PANE)

    // The session arrives before the ledger knows about the run: nothing to bind yet.
    bindPaneProviderSession(facts())
    expect(store.listOpenRuns()).toEqual([])

    // The run is recorded (a launch that committed after its first hook), and the next hook of the
    // same pane and session binds it. A memo of the earlier miss would have dropped this session for
    // the rest of the process.
    const run = launch(store, cwd, 'pty-1')
    bindPaneProviderSession(facts())

    expect(sessionOf(store, run.id)).toBe('sess-1')
  })

  it('looks a pane and session up once, not once per hook event', () => {
    const { store, cwd } = temporaryStore()
    launch(store, cwd, 'pty-1')
    rememberPaneKeyForPty('pty-1', PANE)
    const listOpenRuns = vi.spyOn(store, 'listOpenRuns')

    bindPaneProviderSession(facts())
    bindPaneProviderSession(facts())
    bindPaneProviderSession(facts())

    expect(listOpenRuns).toHaveBeenCalledTimes(1)
  })

  it('never throws when the ledger fails, so hook routing is unaffected', () => {
    const { store, cwd } = temporaryStore()
    const run = launch(store, cwd, 'pty-1')
    rememberPaneKeyForPty('pty-1', PANE)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    setLedger(
      new Proxy(store, {
        get: (target, key) =>
          key === 'listOpenRuns'
            ? () => {
                throw new Error('ledger is closed')
              }
            : // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a Proxy get trap receives string | symbol; the fallthrough reads this store's own property.
              target[key as keyof typeof target]
      })
    )

    expect(() => bindPaneProviderSession(facts())).not.toThrow()
    expect(error).toHaveBeenCalled()
    expect(sessionOf(store, run.id)).toBeNull()
  })
})

describe('bound sessions and recovery', () => {
  it('turns the next boot from a restart in the same cwd into a resume', () => {
    const { store, cwd } = temporaryStore()
    const run = launch(store, cwd, 'pty-1')
    rememberPaneKeyForPty('pty-1', PANE)

    // Before the hook the ledger has nothing to resume, which is the P0 this binding closes.
    expect(planRecovery(store.listOpenRuns())[0]).toMatchObject({
      kind: 'restart',
      reason: 'no-provider-session'
    })

    bindPaneProviderSession(facts())

    const action = planRecovery(store.listOpenRuns())[0]
    expect(action).toMatchObject({ runId: run.id, kind: 'resume', cwd })
    expect(action.kind === 'resume' ? action.argv.slice(-2) : []).toEqual(['--resume', 'sess-1'])
  })
})

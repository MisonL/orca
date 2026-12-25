import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SyncDatabase from '../sqlite/sync-database'
import { bootStewardLedger, resetStewardBootForTests, type RecoveryStep } from './boot'
import { setStewardChangeNotifier } from './ledger/change-notifier'
import { setLedger } from './ledger/ledger-singleton'
import { openLedger, type LedgerStore } from './ledger/store'
import type { StewardRun } from './ledger/types'

// The provider graph (daemon, Electron) has no business in a ledger unit test: a host without an
// exit subscription is one of the contract's cases, so the provider is a hand-made stub. The stub is
// swappable, because a daemon restart replaces the provider object and the observer must follow it.
type ProviderStub = {
  onExit?: (listener: (payload: RunExitFacts) => void) => () => void
}

const harness = vi.hoisted(() => ({
  provider: null as unknown,
  replaced: new Set<() => void>()
}))

vi.mock('../ipc/pty/provider/registry', () => ({
  getLocalPtyProvider: () => harness.provider
}))
vi.mock('../ipc/pty/provider/local-provider-rebound', () => ({
  onLocalPtyProviderReplaced: (listener: () => void) => {
    harness.replaced.add(listener)
    return () => {
      harness.replaced.delete(listener)
    }
  }
}))

import {
  buildRunEndedTrigger,
  closeRunsForExitedPty,
  observeRunExits,
  observeRunExit,
  resetRunLifecycleObserverForTests,
  runStateForExit,
  setRunExitNotifier,
  startRunLifecycleObserver,
  terminalStateForExitCode,
  type RunExitFacts
} from './run-lifecycle'

const openStores: LedgerStore[] = []

/** The provider `startRunLifecycleObserver` sees; each test installs the shape it needs. */
function provider(over: ProviderStub = {}): ProviderStub {
  return over
}

/** Install a provider as `setLocalPtyProvider` would, without a daemon to do it. */
function installProvider(next: ProviderStub): void {
  harness.provider = next
}

/** Raise the replacement event the registry raises when the provider object is swapped. */
function notifyProviderReplaced(): void {
  for (const listener of harness.replaced) {
    listener()
  }
}

function replaceProvider(next: ProviderStub): void {
  installProvider(next)
  notifyProviderReplaced()
}

function temporaryStore(): { store: LedgerStore; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'steward-lifecycle-'))
  const path = join(directory, 'ledger.db')
  const store = openLedger(path)
  openStores.push(store)
  return { store, path }
}

/** A run row as the ledger holds it after one launch, with the project and task it hangs from. */
function launch(store: LedgerStore, id: string, ptyId: string): StewardRun {
  store.upsertProject({
    id: 'p1',
    worktreeId: 'r::/tmp/a',
    kind: 'folder',
    permissionLevel: 'standard'
  })
  if (!store.findTaskByGoal('p1', '手动会话')) {
    store.createTask({ id: 't1', projectId: 'p1', goal: '手动会话', acceptance: '' })
  }
  return store.startRun({
    id,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    agentCommand: 'claude',
    agentArgs: '',
    agentEnv: {},
    cwd: '/tmp/a',
    environmentId: '/tmp/a',
    ptyId
  }).run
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

function endedOf(path: string, runId: string): number | null {
  const db = new SyncDatabase(path)
  try {
    const row = db.prepare('SELECT endedAt FROM steward_runs WHERE id = ?').get(runId)
    return row?.endedAt === null || row?.endedAt === undefined ? null : Number(row.endedAt)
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

/** A clean, host-vouched exit: the only shape that proves an agent finished its work by itself. */
const exit = (over: Partial<RunExitFacts> = {}): RunExitFacts => ({
  id: 'pty-1',
  code: 0,
  cause: { kind: 'exited', exitCode: 0 },
  ...over
})

afterEach(() => {
  vi.restoreAllMocks()
  setRunExitNotifier(null)
  setLedger(null)
  setStewardChangeNotifier(null)
  resetRunLifecycleObserverForTests()
  resetStewardBootForTests()
  harness.provider = null
  harness.replaced.clear()
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed by the test
    }
  }
})

describe('terminalStateForExitCode', () => {
  it('maps a status the host vouched for', () => {
    expect(terminalStateForExitCode(0)).toBe('finished')
    expect(terminalStateForExitCode(1)).toBe('failed')
  })
})

describe('runStateForExit', () => {
  it('finishes a run the user closed, whatever status the teardown reported', () => {
    // Closing a terminal in Orca synthesizes a status; it says nothing about the agent's work.
    expect(runStateForExit({ cause: { kind: 'operator_close' } })).toBe('finished')
  })

  it('reads the host-vouched status of a process that ended on its own', () => {
    expect(runStateForExit({ cause: { kind: 'exited', exitCode: 0 } })).toBe('finished')
    expect(runStateForExit({ cause: { kind: 'exited', exitCode: 3 } })).toBe('failed')
  })

  it('proves nothing about a signaled process, so the run stays in flight', () => {
    // The agent did not choose to stop: this is what a daemon-wide kill during an update looks like.
    expect(runStateForExit({ cause: { kind: 'signaled', signal: 9 } })).toBeNull()
  })

  it('proves nothing about any unknown cause, old daemons included', () => {
    expect(runStateForExit({ cause: { kind: 'unknown', reason: 'stop_unverified' } })).toBeNull()
    expect(
      runStateForExit({ cause: { kind: 'unknown', reason: 'host_status_unavailable' } })
    ).toBeNull()
    // An old daemon reports zero here, and zero cannot be told apart from a signal.
    expect(runStateForExit({ cause: { kind: 'unknown', reason: 'cause_unreported' } })).toBeNull()
  })

  it('proves nothing when the daemon reports no cause at all', () => {
    expect(runStateForExit({ cause: undefined })).toBeNull()
  })
})

describe('closeRunsForExitedPty: exits that prove nothing', () => {
  it('leaves a signaled run open so the next boot can recover it', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')

    expect(
      closeRunsForExitedPty(store, exit({ code: 137, cause: { kind: 'signaled', signal: 9 } }))
    ).toEqual([])
    expect(stateOf(path, run.id)).toBe('running')
    expect(endedOf(path, run.id)).toBeNull()
    expect(eventsOf(path, run.id)).toEqual([])
  })

  it('leaves a run open when the cause is unknown or missing', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')

    expect(
      closeRunsForExitedPty(
        store,
        exit({ code: -1, cause: { kind: 'unknown', reason: 'stop_unverified' } })
      )
    ).toEqual([])
    expect(
      closeRunsForExitedPty(store, exit({ cause: { kind: 'unknown', reason: 'cause_unreported' } }))
    ).toEqual([])
    // An older daemon sends only a code, and a bare zero is ambiguous.
    expect(closeRunsForExitedPty(store, exit({ cause: undefined }))).toEqual([])
    expect(stateOf(path, run.id)).toBe('running')
    expect(eventsOf(path, run.id)).toEqual([])
  })

  it('keeps a closed run closed after a later signal', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')

    closeRunsForExitedPty(store, exit())
    expect(
      closeRunsForExitedPty(store, exit({ code: 137, cause: { kind: 'signaled', signal: 9 } }))
    ).toEqual([])
    expect(stateOf(path, run.id)).toBe('finished')
    expect(eventsOf(path, run.id)).toHaveLength(1)
  })
})

describe('closeRunsForExitedPty: a run a watchdog ended', () => {
  it('settles failed even though its exit looks clean', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    // The watchdog wrote its record and then killed the process; the daemon reports a plain exit 0.
    store.appendEvent({
      runId: run.id,
      kind: 'watchdog-terminated',
      payload: JSON.stringify({ reason: 'silent', detail: 'no event for two hours' }),
      at: 1_700_000_000_000
    })

    expect(closeRunsForExitedPty(store, exit())).toEqual([run.id])
    // Mutation: pass `state` through unchanged → the killed run reads as a clean finish and the
    // router settles a report the worker never wrote.
    expect(stateOf(path, run.id)).toBe('failed')
  })
})

describe('closeRunsForExitedPty', () => {
  it('closes the run that recorded the exiting pty, and only that one', () => {
    const { store, path } = temporaryStore()
    const exiting = launch(store, 'run-exit', 'pty-1')
    const other = launch(store, 'run-other', 'pty-2')

    expect(closeRunsForExitedPty(store, exit()).map((id) => id)).toEqual([exiting.id])
    expect(stateOf(path, exiting.id)).toBe('finished')
    expect(stateOf(path, other.id)).toBe('running')
    // The end is recorded, not only the state: a finished run without a time would read as running.
    expect(endedOf(path, exiting.id)).not.toBeNull()
    expect(endedOf(path, other.id)).toBeNull()
  })

  it('writes one event carrying the exit code, incarnation and cause', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')

    closeRunsForExitedPty(
      store,
      exit({ code: 0, incarnationId: 'inc-7', cause: { kind: 'exited', exitCode: 0 } })
    )

    const events = eventsOf(path, run.id)
    expect(events.map((event) => event.kind)).toEqual(['finished'])
    expect(JSON.parse(events[0].payload)).toMatchObject({
      source: 'pty-exit',
      ptyId: 'pty-1',
      code: 0,
      incarnationId: 'inc-7',
      cause: { kind: 'exited', exitCode: 0 }
    })
  })

  it('finishes a run whose terminal the user closed, whatever status the teardown reported', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')

    closeRunsForExitedPty(store, exit({ code: 143, cause: { kind: 'operator_close' } }))

    expect(stateOf(path, run.id)).toBe('finished')
    const events = eventsOf(path, run.id)
    expect(events.map((event) => event.kind)).toEqual(['finished'])
    // The whole cause is kept: "why did this end" is the one question a closed run cannot answer later.
    expect(JSON.parse(events[0].payload)).toMatchObject({
      source: 'pty-exit',
      code: 143,
      cause: { kind: 'operator_close' }
    })
  })

  it('fails a run whose terminal exited non-zero, with a failed event', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')

    closeRunsForExitedPty(store, exit({ code: 1, cause: { kind: 'exited', exitCode: 1 } }))

    expect(stateOf(path, run.id)).toBe('failed')
    expect(eventsOf(path, run.id).map((event) => event.kind)).toEqual(['failed'])
  })

  it('ignores a pty no run recorded', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')

    expect(closeRunsForExitedPty(store, exit({ id: 'pty-shell' }))).toEqual([])
    expect(stateOf(path, run.id)).toBe('running')
    expect(eventsOf(path, run.id)).toEqual([])
  })

  it('ignores a run that recorded no pty at all', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', '')

    // An empty pty id matches nothing, including another run's empty one.
    expect(closeRunsForExitedPty(store, exit({ id: '' }))).toEqual([])
    expect(closeRunsForExitedPty(store, exit({ id: 'pty-1' }))).toEqual([])
    expect(stateOf(path, run.id)).toBe('running')
  })

  it('is idempotent: a repeated exit for the same pty closes nothing the second time', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')

    expect(closeRunsForExitedPty(store, exit())).toEqual([run.id])
    expect(closeRunsForExitedPty(store, exit())).toEqual([])
    // One state and one event: the second exit must not overwrite how the run ended.
    expect(stateOf(path, run.id)).toBe('finished')
    expect(eventsOf(path, run.id)).toHaveLength(1)
  })

  it('leaves a recovering run alone: a late exit must not close the run recovery is bringing back', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    store.claimRun(run.id, 'attempt-1')

    expect(closeRunsForExitedPty(store, exit())).toEqual([])
    expect(stateOf(path, run.id)).toBe('recovering')
    expect(eventsOf(path, run.id).map((event) => event.kind)).toEqual(['recovery'])
  })

  it('never rewrites a run that already ended', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    store.finishRun(run.id, 'needs-human')

    expect(closeRunsForExitedPty(store, exit({ code: 0 }))).toEqual([])
    expect(stateOf(path, run.id)).toBe('needs-human')
  })

  it('keeps closing the other runs when one row cannot be written', () => {
    const { store } = temporaryStore()
    const first = launch(store, 'run-1', 'pty-1')
    const second = launch(store, 'run-2', 'pty-1')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failing = new Proxy(store, {
      get: (target, key) =>
        key === 'finishRun'
          ? (id: string, ...rest: unknown[]) => {
              if (id === first.id) {
                throw new Error('disk full')
              }
              return (target.finishRun as (...args: unknown[]) => void)(id, ...rest)
            }
          : // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a Proxy get trap receives string | symbol; the fallthrough reads this store's own property.
            target[key as keyof typeof target]
    })

    expect(closeRunsForExitedPty(failing, exit())).toEqual([second.id])
    expect(error).toHaveBeenCalled()
  })
})

describe('observeRunExit', () => {
  it('does nothing while the ledger is not booted', () => {
    setLedger(null)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => observeRunExit(exit())).not.toThrow()
    // No ledger means nothing was recorded, so there is nothing to close and nothing to report.
    expect(error).not.toHaveBeenCalled()
  })

  it('closes the run of the exiting pty through the installed ledger', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    setLedger(store)

    observeRunExit(exit({ code: 0 }))
    expect(stateOf(path, run.id)).toBe('finished')
  })

  it('tells the UI a run changed when an exit closes one', () => {
    const { store } = temporaryStore()
    launch(store, 'run-1', 'pty-1')
    setLedger(store)
    const changed = vi.fn()
    setStewardChangeNotifier(changed)

    observeRunExit(exit())

    expect(changed).toHaveBeenCalledWith('run', undefined)
  })

  it('stays quiet when the exit proves nothing and no run is closed', () => {
    const { store } = temporaryStore()
    launch(store, 'run-1', 'pty-1')
    setLedger(store)
    const changed = vi.fn()
    setStewardChangeNotifier(changed)

    // A daemon-wide kill during an update: the run stays in flight, so there is nothing to report.
    observeRunExit(exit({ code: 137, cause: { kind: 'signaled', signal: 9 } }))

    expect(changed).not.toHaveBeenCalled()
  })

  it('never throws when the ledger read fails, so the provider exit fan-out survives', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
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

    expect(() => observeRunExit(exit())).not.toThrow()
    expect(error).toHaveBeenCalled()
    expect(stateOf(path, run.id)).toBe('running')
  })
})

describe('the line observeRunExit logs about a close', () => {
  it('names the state it actually wrote when a watchdog had ended the run', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    setLedger(store)
    store.appendEvent({
      runId: run.id,
      kind: 'watchdog-terminated',
      payload: JSON.stringify({ reason: 'look-timeout', detail: 'the awake cap' }),
      at: 1_700_000_000_000
    })
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    observeRunExit(exit({ code: 0, cause: { kind: 'operator_close' } }))

    // Mutation: log the state `runStateForExit` inferred instead of the one written → this line names
    // `finished` while the row says `failed`, which is the contradiction found on the test box on
    // 2026-12-25 while diagnosing M5 §4.11. A person chasing that bug is the one it misleads. Only the
    // state words are pinned, not the sentence around them: this is a fact about the ledger, not copy.
    expect(stateOf(path, run.id)).toBe('failed')
    expect(info).toHaveBeenCalledWith(expect.stringContaining('failed'))
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining('finished'))
  })

  it('names each state a mixed batch wrote, and how many of each', () => {
    const { store, path } = temporaryStore()
    const killedRun = launch(store, 'run-1', 'pty-1')
    const cleanRun = launch(store, 'run-2', 'pty-1')
    setLedger(store)
    store.appendEvent({
      runId: killedRun.id,
      kind: 'watchdog-terminated',
      payload: JSON.stringify({ reason: 'silent', detail: 'no events' }),
      at: 1_700_000_000_000
    })
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    observeRunExit(exit({ code: 0, cause: { kind: 'operator_close' } }))

    // One exit, two runs, two endings: C-M4-22 moves only the killed one. A line that reported the
    // batch as one state — or as only the first run's — is the thing this change exists to stop.
    expect(stateOf(path, killedRun.id)).toBe('failed')
    expect(stateOf(path, cleanRun.id)).toBe('finished')
    expect(info).toHaveBeenCalledWith(expect.stringContaining('failed, finished'))
  })

  it('counts runs that ended the same way instead of naming the state twice', () => {
    const { store, path } = temporaryStore()
    const first = launch(store, 'run-1', 'pty-1')
    const second = launch(store, 'run-2', 'pty-1')
    setLedger(store)
    for (const run of [first, second]) {
      store.appendEvent({
        runId: run.id,
        kind: 'watchdog-terminated',
        payload: JSON.stringify({ reason: 'silent', detail: 'no events' }),
        at: 1_700_000_000_000
      })
    }
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    observeRunExit(exit({ code: 0, cause: { kind: 'operator_close' } }))

    expect(stateOf(path, first.id)).toBe('failed')
    expect(stateOf(path, second.id)).toBe('failed')
    expect(info).toHaveBeenCalledWith(expect.stringContaining('failed x2'))
  })
})

describe('observeRunExits', () => {
  it('subscribes the ledger to the source and returns its unsubscribe', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    setLedger(store)
    let listener: ((payload: RunExitFacts) => void) | null = null
    const unsubscribe = vi.fn()
    const source = {
      onExit: (next: (payload: RunExitFacts) => void) => {
        listener = next
        return unsubscribe
      }
    }

    const stop = observeRunExits(source)
    listener!(exit())
    expect(stateOf(path, run.id)).toBe('finished')
    expect(stop).toBe(unsubscribe)
  })

  it('returns a no-op unsubscribe when there is no source to subscribe to', () => {
    expect(() => observeRunExits(null)()).not.toThrow()
    expect(() => observeRunExits(undefined)()).not.toThrow()
  })

  it('survives a provider that refuses the subscription', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const source = {
      onExit: () => {
        throw new Error('provider not configured')
      }
    }
    expect(() => observeRunExits(source)()).not.toThrow()
    expect(error).toHaveBeenCalled()
  })
})

describe('startRunLifecycleObserver', () => {
  it('subscribes the ledger to the local provider', async () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    setLedger(store)
    let listener: ((payload: RunExitFacts) => void) | null = null
    installProvider(
      provider({
        onExit: (next: (payload: RunExitFacts) => void) => {
          listener = next
          return () => {}
        }
      })
    )

    await startRunLifecycleObserver()

    listener!(exit())
    expect(stateOf(path, run.id)).toBe('finished')
  })

  it('replaces its subscription instead of stacking a second one', async () => {
    const firstUnsub = vi.fn()
    const subscribe = vi.fn(() => firstUnsub)
    installProvider(provider({ onExit: subscribe }))

    await startRunLifecycleObserver()
    await startRunLifecycleObserver()

    // The second start takes over: the first subscription is released, so one exit is handled once.
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(firstUnsub).toHaveBeenCalledTimes(1)
  })

  it('re-subscribes to the provider that replaced the one it was listening to', async () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    setLedger(store)
    const oldUnsub = vi.fn()
    installProvider(provider({ onExit: () => oldUnsub }))
    await startRunLifecycleObserver()

    // A daemon restart disposes the old provider and installs a new one; only the new one will ever
    // report an exit again.
    let listener: ((payload: RunExitFacts) => void) | null = null
    const newUnsub = vi.fn()
    replaceProvider(
      provider({
        onExit: (next: (payload: RunExitFacts) => void) => {
          listener = next
          return newUnsub
        }
      })
    )

    expect(oldUnsub).toHaveBeenCalledTimes(1)
    listener!(exit())
    expect(stateOf(path, run.id)).toBe('finished')
  })

  it('keeps one subscription across repeated replacements, and closes a run once', async () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    setLedger(store)
    installProvider(provider({ onExit: () => () => {} }))
    await startRunLifecycleObserver()

    const unsubscribes = [vi.fn(), vi.fn()]
    const listeners: ((payload: RunExitFacts) => void)[] = []
    const withListener = (index: number) =>
      provider({
        onExit: (next: (payload: RunExitFacts) => void) => {
          listeners.push(next)
          return unsubscribes[index]
        }
      })

    replaceProvider(withListener(0))
    replaceProvider(withListener(1))
    // Only the latest subscription is live: every earlier one was released on replacement.
    expect(unsubscribes[0]).toHaveBeenCalledTimes(1)
    expect(listeners).toHaveLength(2)

    listeners[1](exit())
    expect(stateOf(path, run.id)).toBe('finished')
    expect(eventsOf(path, run.id)).toHaveLength(1)
  })

  it('does not crash a host whose provider cannot report exits', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    // No `onExit` at all: the same shape a provider that failed to configure has.
    installProvider(provider())

    await expect(startRunLifecycleObserver()).resolves.toBeUndefined()
    expect(error).toHaveBeenCalled()
  })
})

describe('a flagged exit and the router', () => {
  it('notifies for a signaled exit even though nothing is closed', () => {
    const { store } = temporaryStore()
    launch(store, 'run-1', 'pty-1')
    setLedger(store)
    const seen: RunExitFacts[] = []
    setRunExitNotifier((_run, e) => seen.push(e))
    observeRunExit(exit({ code: 137, cause: { kind: 'signaled', signal: 9 } }))
    expect(seen).toHaveLength(1)
  })

  it('does not notify for a pty no run recorded', () => {
    const { store } = temporaryStore()
    setLedger(store)
    const seen: unknown[] = []
    setRunExitNotifier((_run, e) => seen.push(e))
    observeRunExit({ id: 'pty-unknown', code: 0, cause: { kind: 'exited', exitCode: 0 } })
    expect(seen).toHaveLength(0)
  })

  it('does not notify for a run whose recovery owns the session', () => {
    const { store } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    // A recovery already claimed this run: the old pty's exit can arrive late, and judging the run
    // on it would race the recovery that is bringing it back.
    store.setRunState(run.id, 'recovering')
    setLedger(store)
    const seen: unknown[] = []
    setRunExitNotifier((_run, e) => seen.push(e))

    observeRunExit(exit({ code: 137, cause: { kind: 'signaled', signal: 9 } }))

    expect(seen).toHaveLength(0)
  })

  it('leaves the run open while it notifies, and closes it afterwards', () => {
    const { store } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    setLedger(store)
    const statesSeen: string[] = []
    setRunExitNotifier((notified) => {
      statesSeen.push(`${notified.id}:${store.getRun(run.id)?.state ?? 'gone'}`)
    })

    observeRunExit(exit())

    // The trigger goes out while the run is still in flight (that is what lets it be attributed),
    // and the close lands by the time `observeRunExit` returns: the runner defers each submission by
    // a microtask, so the judgement that follows sees an ended run.
    expect(statesSeen).toEqual([`run-1:running`])
    expect(store.getRun(run.id)?.state).toBe('finished')
  })

  it('notifies once per run when one session holds two', () => {
    const { store } = temporaryStore()
    launch(store, 'run-1', 'pty-1')
    launch(store, 'run-2', 'pty-1')
    setLedger(store)
    const seen: string[] = []
    setRunExitNotifier((run) => seen.push(run.id))

    observeRunExit(exit())

    // Both runs are closed by this exit; a session-level notification would leave the second one
    // closed without ever being judged.
    expect(seen.sort()).toEqual(['run-1', 'run-2'])
    expect(store.getRun('run-1')?.state).toBe('finished')
    expect(store.getRun('run-2')?.state).toBe('finished')
  })

  it('survives a notifier that throws, and still closes the run', () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    setLedger(store)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    setRunExitNotifier(() => {
      throw new Error('the router is not ready')
    })

    expect(() => observeRunExit(exit())).not.toThrow()

    // The provider's exit fan-out is not the router's to break: the close still lands.
    expect(stateOf(path, run.id)).toBe('finished')
    expect(error).toHaveBeenCalled()
  })

  it('buildRunEndedTrigger names the exit, not the absence of one', () => {
    const { store } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    const subject = { ...run, projectId: 'p1' }
    expect(
      buildRunEndedTrigger(subject, {
        id: 'pty-1',
        code: 137,
        cause: { kind: 'signaled', signal: 9 }
      })
    ).toMatchObject({
      kind: 'run-ended',
      id: 'run:run-1:pty-1:cause:signaled',
      projectId: 'p1',
      runId: 'run-1',
      cause: 'signaled',
      exitCode: null
    })
    expect(
      buildRunEndedTrigger(subject, {
        id: 'pty-1',
        code: 3,
        cause: { kind: 'exited', exitCode: 3 }
      })
    ).toMatchObject({ id: 'run:run-1:pty-1:exit:3', cause: 'exited', exitCode: 3 })
    expect(buildRunEndedTrigger(subject, { id: 'pty-1', code: 0 })).toMatchObject({
      id: 'run:run-1:pty-1:cause:unreported',
      cause: null,
      exitCode: null
    })
  })
})

describe('a signaled exit and the next boot', () => {
  it('is recovered by boot instead of being closed for good', async () => {
    const { store, path } = temporaryStore()
    const run = launch(store, 'run-1', 'pty-1')
    setLedger(store)

    // The daemon kills every PTY during an automatic update: the run must survive that as in flight.
    observeRunExit(exit({ code: 137, cause: { kind: 'signaled', signal: 9 } }))
    expect(stateOf(path, run.id)).toBe('running')
    store.close()

    // Boot opens the same ledger itself, exactly as the next launch of the app would.
    const recover = vi.fn<RecoveryStep>(async () => [])
    await bootStewardLedger({
      ledgerPath: path,
      recover,
      probeLive: async () => ({ ids: new Set<string>(), complete: true })
    })

    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover.mock.calls[0][1].map((entry) => entry.id)).toEqual([run.id])
  })
})

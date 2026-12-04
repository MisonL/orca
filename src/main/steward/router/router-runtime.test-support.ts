/**
 * Shared doubles for the router-runtime suites: the reasoning session (no model is called) and the
 * pane map `stopRun` resolves a run's terminal handle through, plus the ledger fixture and helpers
 * both files drive. Import this module before `./router-runtime`: its mocks must register while the
 * runtime module is still unloaded, which is why they live in a support module instead of a test.
 */
import { afterEach, beforeEach, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { StewardDispatchRuntime } from '../dispatch/dispatch-task'
import * as ledgerSingleton from '../ledger/ledger-singleton'
import type { LedgerStore } from '../ledger/store'
import * as lifecycle from '../run-lifecycle'
import * as s from './runner.test-support'
import type { RunUsageLookup } from '../budget/run-cost-from-usage'
import { startRouterRuntime, type StopRuntime } from './router-runtime'

const session = vi.hoisted(() => ({
  /** What `cwdForProject` answered, per project it was asked about. */
  cwd: [] as string[],
  disposed: 0,
  /** The pane map `stopRun` resolves a run's terminal handle through. */
  panes: new Map<string, string>()
}))

/** How often the session double was disposed: one per wiring the tests tear down. */
export function disposedCount(): number {
  return session.disposed
}

vi.mock('./router-session', () => ({
  createRouterSession: (input: { cwdForProject(projectId: string): string | null }) => ({
    draftPlan: async (trigger: RouterTrigger) => {
      const cwd = input.cwdForProject(trigger.projectId)
      return cwd === null
        ? null
        : {
            goal: 'fix the build',
            acceptance: { criteria: ['pnpm test passes'], readonly: false },
            agent: 'claude'
          }
    },
    acceptance: async (
      _run: unknown,
      evidence: { commandEvents: { id: string }[] },
      required: string[]
    ) => {
      // The real session falls back to the project's directory when the run row names none, so this
      // is the call that exercises `cwdForProject` on a path the wiring actually reaches.
      session.cwd.push(`p1=${input.cwdForProject('p1') ?? 'none'}`)
      return {
        verdict: 'accept',
        criteria: required.map((criterion) => ({
          criterion,
          met: true,
          evidenceRef: evidence.commandEvents[0]?.id ?? null
        }))
      }
    },
    dispose: () => {
      session.disposed += 1
    }
  })
}))

vi.mock('../../ipc/pty/pane/key-state', () => ({
  ptyPaneKey: session.panes
}))

/** The same map the mocked module exports. */
export const ptyPaneKey = session.panes

export const PANE_KEY = 'tab-1:4e2a1f60-0000-4000-8000-000000000001'

/** The runtime the router is handed: a create that books a run, a close, and a pane lookup. */
export function makeRuntime(over: Partial<StewardDispatchRuntime> = {}): StewardDispatchRuntime {
  return {
    async createTerminal(_selector, options) {
      return { handle: options.preAllocatedHandle, ptyId: 'pty-launched' }
    },
    closeTerminal: async () => ({ closed: true }),
    createPreAllocatedTerminalHandle: () => 'term_preallocated',
    getTerminalHandleForPaneKey: () => null,
    ...over
  }
}

/** The runtime narrowed to what a stop needs; the lookup is optional on the type, not on this double. */
export function stopRuntime(runtime: StewardDispatchRuntime): StopRuntime {
  if (runtime.getTerminalHandleForPaneKey === undefined) {
    throw new Error('the double has no pane lookup')
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the double always supplies the optional pane lookup the narrowing path just checked.
  return runtime as StopRuntime
}

/** A clean exit of `pty-1`: the cause that proves the agent itself stopped. */
export const exited = {
  id: 'pty-1',
  code: 0,
  cause: { kind: 'exited', exitCode: 0 }
} as const

/** A project with one attempt left, and a running run on `pty-1` — all in the process-wide ledger. */
export function bootLedger(): { store: LedgerStore; runId: string } {
  const store = s.makeStore()
  s.state.store = store
  vi.spyOn(ledgerSingleton, 'getLedger').mockReturnValue(store)
  s.seedRunningRun(store, { runId: 'run-1', taskId: 't1', lastEventAt: s.NOW })
  return { store, runId: 'run-1' }
}

/** Lets the runner's one-at-a-time chain, and anything queued behind it, run to its end. */
export async function settle(): Promise<void> {
  for (let pass = 0; pass < 6; pass += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** A stalled card about `runId`: the one old card `stop-run` accepts. */
export function stalledCard(store: LedgerStore, runId: string): number {
  store.appendProjectEventOnce({
    projectId: 'p1',
    kind: 'stalled',
    dedupeKey: 'stall:t1',
    payload: JSON.stringify({ detail: 'No event for 120 minutes.' }),
    runId,
    taskId: 't1'
  })
  const event = store.listProjectEvents('p1').find((candidate) => candidate.kind === 'stalled')
  if (event === undefined) {
    throw new Error('the stalled card was not written')
  }
  return event.id
}

export const wires: { dispose(): void }[] = []
export function wire(
  store: LedgerStore,
  runtime: StewardDispatchRuntime = makeRuntime(),
  runUsage?: RunUsageLookup
): void {
  wires.push(
    startRouterRuntime({
      store,
      runtime,
      ...(runUsage === undefined ? {} : { runUsage })
    })
  )
}

beforeEach(() => {
  // Only the wiring's own timers are fake; pending ledger work still runs on the real loop.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  vi.spyOn(ledgerSingleton, 'getLedger')
  session.cwd.length = 0
  session.disposed = 0
})

afterEach(() => {
  for (const wiring of wires.splice(0)) {
    wiring.dispose()
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
  lifecycle.setRunExitNotifier(null)
  ptyPaneKey.clear()
})

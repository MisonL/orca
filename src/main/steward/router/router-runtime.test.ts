/* eslint-disable max-lines -- Why: this file pins the whole runtime wiring (boot, tick, exit fan-out, dispatch placement for both git and folder projects) against the real runner and dispatch; splitting it would break the shared fixture and its process-wide singletons. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { StewardDispatchRuntime } from '../dispatch/dispatch-task'
import * as ledgerSingleton from '../ledger/ledger-singleton'
import type { LedgerStore } from '../ledger/store'
import * as lifecycle from '../run-lifecycle'
import * as s from './runner.test-support'
import { markDispatched, seedCard } from './runner-runs.test-support'
import * as stallWatchdog from '../watchdog/stall-watchdog'
import { SILENT_ALERT_MINUTES } from '../watchdog/watchdog-scan'
import { SCHEDULE_PARSER_VERSION } from '../triggers/schedule-dialect'
import * as tickModule from './tick'
import * as observerModule from '../../agent-hooks/agent-tool-call-observer'
import * as reconcileModule from './reconcile-unjudged'
import * as routerActions from './router-actions'
import { getRouterActions } from './router-actions'
import { localDayKey } from '../budget/budget-plan'
import type { RunUsageLookup } from '../budget/run-cost-from-usage'
import {
  createStopRun,
  projectWorkingDirectory,
  startRouterRuntime,
  type StopRuntime
} from './router-runtime'
/**
 * The production wiring: the subscriber the exit fan-out calls, the process-wide ledger the reasoning
 * session and the dispatch run through, and a runtime that books a run instead of spawning one. The
 * exit goes through the real `observeRunExit`, so notification and close keep their real order, and
 * the real runner plus the real dispatch judge and start the replacement — nothing here substitutes
 * the router itself. Two modules are doubled: the reasoning session (no model is called) and the
 * pane map `stopRun` resolves the run's terminal handle through.
 */

const session = vi.hoisted(() => ({
  /** What `cwdForProject` answered, per project it was asked about. */
  cwd: [] as string[],
  disposed: 0
}))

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
  ptyPaneKey: new Map<string, string>()
}))

import { ptyPaneKey } from '../../ipc/pty/pane/key-state'

const PANE_KEY = 'tab-1:4e2a1f60-0000-4000-8000-000000000001'

/** The runtime the router is handed: a create that books a run, a close, and a pane lookup. */
function makeRuntime(over: Partial<StewardDispatchRuntime> = {}): StewardDispatchRuntime {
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
function stopRuntime(runtime: StewardDispatchRuntime): StopRuntime {
  if (runtime.getTerminalHandleForPaneKey === undefined) {
    throw new Error('the double has no pane lookup')
  }
  return runtime as StopRuntime
}

/** A clean exit of `pty-1`: the cause that proves the agent itself stopped. */
const exited = {
  id: 'pty-1',
  code: 0,
  cause: { kind: 'exited', exitCode: 0 }
} as const

/** A project with one attempt left, and a running run on `pty-1` — all in the process-wide ledger. */
function bootLedger(): { store: LedgerStore; runId: string } {
  const store = s.makeStore()
  s.state.store = store
  vi.spyOn(ledgerSingleton, 'getLedger').mockReturnValue(store)
  s.seedRunningRun(store, { runId: 'run-1', taskId: 't1', lastEventAt: s.NOW })
  return { store, runId: 'run-1' }
}

/** Lets the runner's one-at-a-time chain, and anything queued behind it, run to its end. */
async function settle(): Promise<void> {
  for (let pass = 0; pass < 6; pass += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** A stalled card about `runId`: the one old card `stop-run` accepts. */
function stalledCard(store: LedgerStore, runId: string): number {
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

const wires: { dispose(): void }[] = []
function wire(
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

describe('startRouterRuntime', () => {
  it('registers itself as the router the IPC layer answers through, until it is disposed', () => {
    const { store } = bootLedger()
    // Not through `wire()`: this handle is disposed here so the assertion can see the clearing.
    const wiring = startRouterRuntime({ store, runtime: makeRuntime() })

    const registered = getRouterActions()
    expect(registered).not.toBeNull()
    expect(typeof registered?.submit).toBe('function')
    expect(typeof registered?.handleHumanAction).toBe('function')

    wiring.dispose()
    expect(getRouterActions()).toBeNull()
  })

  it('mirrors a committed human answer to the IM host, and stops it with the router', async () => {
    const { store } = bootLedger()
    const im = {
      writeBackAnswer: vi.fn(async () => {}),
      notifyScheduleFired: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    const wiring = startRouterRuntime({ store, runtime: makeRuntime(), im })
    const actions = getRouterActions()
    if (actions === null) {
      throw new Error('the router did not register')
    }
    const card = seedCard({ runId: 'run-1', kind: 'router-error' })
    await actions.handleHumanAction({
      action: 'acknowledge',
      targetId: `event:${String(card.eventId)}`,
      decisionId: card.decisionId
    })
    expect(im.writeBackAnswer).toHaveBeenCalledWith({
      decisionId: card.decisionId,
      action: 'acknowledge',
      projectId: 'p1'
    })
    wiring.dispose()
    await settle()
    expect(im.stop).toHaveBeenCalledTimes(1)
  })

  it('records that it judges by run count when the host cannot price runs (§9)', () => {
    const { store } = bootLedger()
    // Nothing has judged yet: a reader must not be able to claim a basis.
    expect(store.budgetBasis()).toBeNull()
    // Not through `wire()`: this handle is disposed here so the second case sees a fresh start.
    const wiring = startRouterRuntime({ store, runtime: makeRuntime() })
    // Mutation: drop the record at start → an orcad-hosted ledger can never say "runs, not dollars".
    expect(store.budgetBasis()).toBe('run-count')
    wiring.dispose()
  })

  it('records the session basis, and a later host replaces it, when runs can be priced (§9)', () => {
    const { store } = bootLedger()
    const first = startRouterRuntime({ store, runtime: makeRuntime() })
    expect(store.budgetBasis()).toBe('run-count')
    first.dispose()
    // A takeover by a host holding the transcript scanner: the recorded fact follows the new judge.
    const second = startRouterRuntime({
      store,
      runtime: makeRuntime(),
      runUsage: async () => null
    })
    // Mutation: write the basis only when the row is absent → the desktop takeover keeps saying
    // "run-count" while it prices every run.
    expect(store.budgetBasis()).toBe('session')
    second.dispose()
  })

  it('judges an exit against a run the close already ended', async () => {
    const { store, runId } = bootLedger()
    wire(store)

    // What the provider's fan-out does: notify while the run is still open, then close it. A `submit`
    // that judged synchronously would read `running`, reach `wait`, and spend the claim for good.
    lifecycle.observeRunExit(exited)
    expect(store.getRun(runId)?.state).toBe('finished')
    await settle()

    const decision = store.listDecisions().find((candidate) => candidate.runId === runId)
    expect(decision?.rule).toBe('retry-run')
    expect(store.getOutcome(runId)?.outcome).toBe('rejected')
    // The replacement is a real dispatch: a second run the ledger holds, chained to the rejected one.
    const replacement = store.listRuns().find((run) => run.id !== runId)
    expect(replacement?.attemptOf).toBe(runId)
    expect(replacement?.state).toBe('running')
  })

  it('keeps the replacement in the workspace the rejected attempt ran in', async () => {
    const { store, runId } = bootLedger()
    // A project row pointing somewhere else: the retry must follow the run's own workspace, not the
    // project's, because that is where the work it replaces actually happened.
    store.upsertProject({
      id: 'p1',
      worktreeId: 'repo-1::/elsewhere/worktree',
      kind: 'git',
      permissionLevel: 'standard'
    })
    wire(store)

    lifecycle.observeRunExit(exited)
    await settle()

    const replacement = store.listRuns().find((run) => run.id !== runId)
    expect(replacement).toMatchObject({ cwd: '/w', worktreeId: '/w' })
  })

  it('reads a project directory out of its workspace id', () => {
    const { store } = bootLedger()
    store.upsertProject({
      id: 'p1',
      worktreeId: 'repo-1::/elsewhere/worktree',
      kind: 'git',
      permissionLevel: 'standard'
    })
    store.upsertProject({
      id: 'p2',
      worktreeId: 'no-separator',
      kind: 'folder',
      permissionLevel: 'standard'
    })

    expect(projectWorkingDirectory(store, 'p1')).toBe('/elsewhere/worktree')
    // No separator means no path: the raw id is not a directory and must not be handed on as one.
    expect(projectWorkingDirectory(store, 'p2')).toBeNull()
    expect(projectWorkingDirectory(store, 'missing')).toBeNull()
  })

  it('runs one stall scan and one tick per minute', async () => {
    const { store } = bootLedger()
    const stall = vi.spyOn(stallWatchdog, 'startWatchdogScan')
    const tick = vi.spyOn(tickModule, 'startTick')
    wire(store)

    await vi.advanceTimersByTimeAsync(60_000)
    await settle()

    expect(stall).toHaveBeenCalledTimes(1)
    const projects = tick.mock.calls.at(-1)?.[0].projects
    expect(projects?.().map((project) => project.id)).toEqual(['p1'])
    // An idle tick leaves no decision and no failure card: that is the whole point of releasing its claim.
    expect(store.listDecisions().filter((d) => d.triggerId.startsWith('tick:p1:'))).toEqual([])
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')).toEqual([])
  })

  it('keeps its timers when a stall scan throws', async () => {
    const { store } = bootLedger()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const scan = vi.spyOn(stallWatchdog, 'startWatchdogScan').mockImplementation(() => {
      throw new Error('the ledger is closed')
    })
    wire(store)

    // An exception escaping the interval would reach the main-process guard; the next minute retries.
    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow()
    expect(error).toHaveBeenCalledWith('[steward] stall scan failed:', expect.any(Error))

    await vi.advanceTimersByTimeAsync(60_000)
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('stops the tick, the scan, the exit subscription, the tool observation and the session on dispose', async () => {
    const { store } = bootLedger()
    const stall = vi.spyOn(stallWatchdog, 'startWatchdogScan')
    const wiring = startRouterRuntime({ store, runtime: makeRuntime() })

    wiring.dispose()
    await vi.advanceTimersByTimeAsync(120_000)

    expect(stall).not.toHaveBeenCalled()
    expect(session.disposed).toBe(1)
    // R11-6: a disposed router is no longer the handle the IPC layer answers through.
    expect(getRouterActions()).toBeNull()
    // Nothing listens on the exit path any more: the fan-out still closes the run, but no judgement
    // is written for it, which is exactly what a disposed router must leave behind.
    lifecycle.observeRunExit(exited)
    await settle()
    expect(store.listDecisions()).toEqual([])
    // A second dispose is what a quit path after an explicit stop does; it must change nothing.
    expect(() => wiring.dispose()).not.toThrow()
    expect(session.disposed).toBe(1)
  })

  it('stops a run through the handle the runtime reports for its pane', async () => {
    const { store, runId } = bootLedger()
    ptyPaneKey.set('pty-1', PANE_KEY)
    const closeTerminal = vi.fn(async () => ({ closed: true }))
    // R4's chain, called the way the runner calls it on a person's `stop-run` answer.
    const stopRun = createStopRun(
      store,
      stopRuntime(
        makeRuntime({
          closeTerminal,
          getTerminalHandleForPaneKey: (paneKey) => (paneKey === PANE_KEY ? 'term_pane' : null)
        })
      )
    )
    stalledCard(store, runId)

    await expect(stopRun(runId)).resolves.toBe('stopped')
    expect(closeTerminal).toHaveBeenCalledWith('term_pane')
    // The stop only closes the terminal; the needs-human state is the runner's, written by its answer.
    expect(store.getRun(runId)?.state).toBe('running')
  })

  it('answers already-ended for a run that is no longer in flight, without closing anything', async () => {
    const { store, runId } = bootLedger()
    ptyPaneKey.set('pty-1', PANE_KEY)
    store.finishRun(runId, 'finished', 1)
    const closeTerminal = vi.fn()
    const stopRun = createStopRun(store, stopRuntime(makeRuntime({ closeTerminal })))

    await expect(stopRun(runId)).resolves.toBe('already-ended')
    await expect(stopRun('no-such-run')).resolves.toBe('already-ended')
    expect(closeTerminal).not.toHaveBeenCalled()
  })

  it('leaves the run alone when no pane maps to its pty', async () => {
    const { store, runId } = bootLedger()
    const closeTerminal = vi.fn(async () => ({ closed: true }))
    // Nothing proves which terminal the run holds, so the stop is a failure the card still asks about.
    await expect(
      createStopRun(store, stopRuntime(makeRuntime({ closeTerminal })))(runId)
    ).resolves.toBe('failed')
    expect(closeTerminal).not.toHaveBeenCalled()
    expect(store.getRun(runId)?.state).toBe('running')
  })

  it('answers failed, not stopped, when the runtime refuses to close the terminal', async () => {
    const { store, runId } = bootLedger()
    ptyPaneKey.set('pty-1', PANE_KEY)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stopRun = createStopRun(
      store,
      stopRuntime(
        makeRuntime({
          closeTerminal: async () => {
            throw new Error('the terminal is gone')
          },
          getTerminalHandleForPaneKey: () => 'term_pane'
        })
      )
    )
    await expect(stopRun(runId)).resolves.toBe('failed')
    // The run is still in flight: a stop that did not happen must say which run and handle.
    expect(error).toHaveBeenCalledWith(
      '[steward] stop-run run-1: closing term_pane failed:',
      expect.any(Error)
    )
  })

  it('answers already-ended when the run ended before its pane could be mapped', async () => {
    const { store, runId } = bootLedger()
    const closeTerminal = vi.fn()
    // The pty is gone (nothing maps its pane), and while the stop was deciding, the exit closed the
    // run: there is nothing left to stop, and the card must not keep asking.
    const stopRun = createStopRun(store, stopRuntime(makeRuntime({ closeTerminal })))
    const original = store.getRun.bind(store)
    const finish = store.finishRun.bind(store)
    let reads = 0
    // The exit closes the run between the stop's first read and the re-read that follows the miss.
    vi.spyOn(store, 'getRun').mockImplementation((id) => {
      reads += 1
      const run = original(id)
      if (reads === 1) {
        finish(id, 'finished', 2)
      }
      return run
    })

    await expect(stopRun(runId)).resolves.toBe('already-ended')
    expect(reads).toBe(2)
    expect(closeTerminal).not.toHaveBeenCalled()
  })

  it('answers failed, with the run and pty logged, when the pty maps to no handle and the run is in flight', async () => {
    const { store, runId } = bootLedger()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const closeTerminal = vi.fn()

    await expect(
      createStopRun(store, stopRuntime(makeRuntime({ closeTerminal })))(runId)
    ).resolves.toBe('failed')
    expect(error).toHaveBeenCalledWith(
      '[steward] stop-run run-1: pty pty-1 maps to no terminal handle, and the run is still in flight'
    )
    expect(closeTerminal).not.toHaveBeenCalled()
  })

  it('refuses to start on a runtime that cannot look a pane up, rather than failing every stop', () => {
    const { store } = bootLedger()
    const runtime = makeRuntime()
    delete runtime.getTerminalHandleForPaneKey

    expect(() => startRouterRuntime({ store, runtime })).toThrow(
      'steward router needs the runtime’s getTerminalHandleForPaneKey to stop runs'
    )
  })

  it('answers already-ended when the handle turns stale because the exit closed the run', async () => {
    const { store, runId } = bootLedger()
    ptyPaneKey.set('pty-1', PANE_KEY)
    // The real close throws `terminal_handle_stale` for a pane that left the layout; the exit that
    // emptied the pane also closes the run, and that close is what the ledger now says.
    const stopRun = createStopRun(
      store,
      stopRuntime(
        makeRuntime({
          closeTerminal: async () => {
            store.finishRun(runId, 'finished', 2)
            throw new Error('terminal_handle_stale')
          },
          getTerminalHandleForPaneKey: () => 'term_pane'
        })
      )
    )
    await expect(stopRun(runId)).resolves.toBe('already-ended')
  })
})

describe('startRouterRuntime with a dollar budget (M4 §9)', () => {
  /** Wire the router with a settings reader the case controls. */
  function wireWithBudget(
    store: LedgerStore,
    settings: () => {
      enabled?: boolean
      estimatedUsdPerAttempt?: number
      projectUsdCapPerDay?: number | null
      globalUsdCapPerDay?: number | null
    } | null
  ): void {
    wires.push(startRouterRuntime({ store, runtime: makeRuntime(), budgetSettings: settings }))
  }

  it('claims the day’s budget for an attempt it dispatches', async () => {
    const { store, runId } = bootLedger()
    // The replacement a rejected run earns is a real dispatch, and the settings say to claim $2 for it.
    wireWithBudget(store, () => ({ enabled: true, estimatedUsdPerAttempt: 2 }))

    lifecycle.observeRunExit(exited)
    await settle()

    const replacement = store.listRuns().find((run) => run.id !== runId)
    expect(replacement).toBeDefined()
    // Mutation: build the runner without the budget reader → the replacement exists with no
    // reservation, and a project at its cap keeps starting work.
    expect(replacement === undefined ? null : store.reservationOf(replacement.id)).toMatchObject({
      estimatedUsd: 2,
      settledAt: null
    })
  })

  it('claims nothing when the settings block is not enabled', async () => {
    const { store, runId } = bootLedger()
    wireWithBudget(store, () => ({ enabled: false }))

    lifecycle.observeRunExit(exited)
    await settle()

    const replacement = store.listRuns().find((run) => run.id !== runId)
    // Mutation: treat an unenabled block as "use the defaults" → an existing profile starts refusing
    // work at $5 a day, which is exactly what the ruling says must not happen.
    expect(replacement === undefined ? null : store.reservationOf(replacement.id)).toBeNull()
  })

  it('refuses a start the day cannot afford, and records why', async () => {
    const { store, runId } = bootLedger()
    // Today already holds $5 of a $5 project cap: the replacement cannot be claimed.
    store.claimReservation({
      projectId: 'p1',
      runId: 'spent-today',
      dayKey: localDayKey(Date.now()),
      estimatedUsd: 5,
      caps: { projectUsd: null, globalUsd: null },
      at: 1
    })
    wireWithBudget(store, () => ({
      enabled: true,
      estimatedUsdPerAttempt: 1,
      projectUsdCapPerDay: 5
    }))

    lifecycle.observeRunExit(exited)
    await settle()

    // Nothing started: the run the retry would have replaced stays alone, and no reservation was
    // written for an attempt that never existed.
    expect(store.listRuns().filter((run) => run.id !== runId)).toEqual([])
    // Mutation: swallow the refusal (or drop the budget from the dispatch) → a run appears and the
    // day is silently overspent.
    const decision = store
      .listDecisions()
      .find((candidate) => candidate.triggerId === 'run:run-1:pty-1:exit:0')
    expect(decision?.verdict.reason).toContain('budget is spent')
    expect(decision?.verdict.reason).toContain('$5.00')
  })

  it('beats the reservation of a run still in flight, once a minute', async () => {
    const { store } = bootLedger()
    const { runId } = store.beginAttemptRun({
      decisionId: 0,
      taskId: 't-budget',
      projectId: 'p1',
      goal: 'g',
      acceptance: 'a',
      cwd: '/w',
      budget: {
        dayKey: localDayKey(Date.now()),
        estimatedUsd: 1,
        projectUsdCap: 5,
        globalUsdCap: 60
      }
    })
    const claimedAt = store.reservationOf(runId)?.heartbeatAt ?? 0
    wire(store)

    await vi.advanceTimersByTimeAsync(60_000)
    const beat = store.reservationOf(runId)
    // Mutation: drop `store.heartbeatReservations(now)` from the minute pass → a long run's heartbeat
    // freezes at its claim and the reclaim closes its reservation mid-flight.
    expect(beat?.settledAt).toBeNull()
    expect(beat?.heartbeatAt ?? 0).toBeGreaterThan(claimedAt)
  })

  it('closes a dead owner’s reservation at boot, before anything judges', () => {
    const { store } = bootLedger()
    // A reservation nobody will settle: its run does not exist (a process that died mid-dispatch).
    store.claimReservation({
      projectId: 'p1',
      runId: 'dead-run',
      dayKey: localDayKey(Date.now()),
      estimatedUsd: 2,
      caps: { projectUsd: null, globalUsd: null },
      at: Date.now() - 4 * 60_000
    })

    wire(store)

    // Mutation: drop the boot sweep → the row stays open for ever and the day keeps money no live run
    // is holding; the audit line is what a person would look for.
    expect(store.reservationOf('dead-run')?.settledAt).toEqual(expect.any(Number))
    expect(
      store.listProjectEvents('p1').filter((event) => event.kind === 'budget-reservation-reclaimed')
    ).toHaveLength(1)
  })
})

describe('startRouterRuntime boot reconciliation', () => {
  /** A run the exit fan-out closed while nobody could judge it: `finished`, with the exit event. */
  function endUnjudged(store: LedgerStore, runId: string): void {
    store.finishRun(runId, 'finished', s.NOW, {
      kind: 'finished',
      payload: JSON.stringify({
        source: 'pty-exit',
        ptyId: 'pty-1',
        code: 0,
        cause: { kind: 'exited', exitCode: 0 }
      }),
      at: s.NOW
    })
  }

  it('re-asks the runs that ended unjudged, once the router is the one IPC answers through', async () => {
    const { store, runId } = bootLedger()
    // Closed before the router existed (`finished` with a provable exit): what a crash mid-boot or a
    // missing notifier leaves behind.
    // The router started this run: the sweep only re-asks a dispatch's own runs.
    markDispatched(store, runId)
    endUnjudged(store, runId)
    expect(store.listDecisions().every((decision) => decision.rule === 'dispatch-task')).toBe(true)
    const registered = vi.spyOn(routerActions, 'setRouterActions')

    wire(store)
    // Synchronous on the boot path: the sweep starts before `startRouterRuntime` returns.
    expect(registered).toHaveBeenCalled()
    await settle()

    const decision = store
      .listDecisions()
      .find((candidate) => candidate.triggerId === 'run:run-1:pty-1:exit:0')
    expect(decision?.runId).toBe(runId)
    expect(store.getOutcome(runId)).not.toBeNull()
  })

  it('asks for the sweep exactly once per start, whatever the ledger holds', () => {
    const { store } = bootLedger()
    const reconcile = vi.spyOn(reconcileModule, 'reconcileUnjudgedRuns')

    wire(store)

    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile.mock.calls[0][0].store).toBe(store)
  })

  it('logs a failed sweep and still starts', async () => {
    const { store } = bootLedger()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    // The runner's `submit` is the only way into the sweep, and a chain that rejects is the worst
    // case: the sweep itself must still answer with a summary.
    const failing = vi
      .spyOn(reconcileModule, 'reconcileUnjudgedRuns')
      .mockRejectedValue(new Error('the ledger is locked'))
    const timersBefore = vi.getTimerCount()

    expect(() => wire(store)).not.toThrow()
    await settle()

    expect(error).toHaveBeenCalledWith(
      '[steward] boot reconciliation failed:',
      expect.objectContaining({ message: 'the ledger is locked' })
    )
    expect(getRouterActions()).not.toBeNull()
    expect(vi.getTimerCount()).toBeGreaterThan(timersBefore)
    failing.mockRestore()
  })

  it('never makes the boot fail when a per-run submission throws', async () => {
    const { store, runId } = bootLedger()
    endUnjudged(store, runId)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failing = vi
      .spyOn(reconcileModule, 'reconcileUnjudgedRuns')
      .mockResolvedValue({ submitted: 0, skipped: 1, deferred: 0 })

    expect(() => wire(store)).not.toThrow()
    await settle()

    // A sweep that answered rather than threw is not an error at all; the boot is up either way.
    expect(error).not.toHaveBeenCalled()
    expect(getRouterActions()).not.toBeNull()
    failing.mockRestore()
  })
})

describe('startRouterRuntime when a subscription fails partway', () => {
  it('registers the notifier undo before the install, so a failed install still tries to clean up', () => {
    const { store } = bootLedger()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failing = vi.spyOn(lifecycle, 'setRunExitNotifier').mockImplementation(() => {
      throw new Error('the notifier slot is busy')
    })

    expect(() => startRouterRuntime({ store, runtime: makeRuntime() })).toThrow(
      'the notifier slot is busy'
    )
    failing.mockRestore()
    // A start that threw never registered itself: nothing half-wired answers a person's message.
    expect(getRouterActions()).toBeNull()

    // With the undo registered first, teardown attempts the clear and logs the failure. Registered
    // after the install, the stack would be empty and no clear would even be tried — the notifier
    // left behind by a half-successful install could never be reached by the caller.
    expect(error).toHaveBeenCalledWith(
      '[steward] a router teardown step failed:',
      expect.any(Error)
    )
    expect(lifecycle.hasRunExitNotifierForTests()).toBe(false)
  })

  it('leaves no notifier and no timer behind', () => {
    const { store } = bootLedger()
    // A probe standing in for a router that started earlier: the failed start must take it down with
    // its own subscriptions, not leave it answering exits for a half-wired router.
    let probeCalls = 0
    lifecycle.setRunExitNotifier(() => {
      probeCalls += 1
    })
    // The observer is the last subscription: a failure there must undo the exit notifier and both
    // timers already installed, since the caller gets no handle to undo them.
    const failing = vi.spyOn(observerModule, 'addAgentToolCallObserver').mockImplementation(() => {
      throw new Error('the observer registry is full')
    })
    const timersBefore = vi.getTimerCount()

    expect(() => startRouterRuntime({ store, runtime: makeRuntime() })).toThrow(
      'the observer registry is full'
    )
    failing.mockRestore()

    expect(vi.getTimerCount()).toBe(timersBefore)
    expect(getRouterActions()).toBeNull()
    // The exit fan-out must have nothing to call: a leftover notifier would judge exits for a router
    // that does not exist, and each would log a failed submission for ever.
    expect(lifecycle.hasRunExitNotifierForTests()).toBe(false)
    lifecycle.observeRunExit(exited)
    expect(probeCalls).toBe(0)
  })

  it('reports a claim left unsettled at boot, as its own card', () => {
    // N-S1: the report is a boot step, not just a function — a claim written before a crash is the
    // one fact only the ledger holds, and no later event will ask about it.
    const store = s.makeStore()
    s.state.store = store
    vi.spyOn(ledgerSingleton, 'getLedger').mockReturnValue(store)
    // The ledger stamps `Date.now()`; pin it while the claim is written, then let boot read the real
    // clock again so the claim is already past the ten-minute ceiling.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(s.NOW)
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'message:p1:lost',
      inputJson: '{}'
    })
    clock.mockRestore()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    wire(store)

    const card = store
      .listProjectEvents('p1')
      .find((event) => event.dedupeKey === `stalled-claim:${String(claim.id)}`)
    expect(card?.kind).toBe('router-error')
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('never settled'))
  })
})

describe('startRouterRuntime and a machine that slept (M4 §8.1 ruling)', () => {
  const MINUTE = 60_000

  /**
   * Wire the router with an awake clock the case controls, and a runtime that can prove a kill —
   * without that proof a stop writes nothing, and a scan reading the wrong silence would change the
   * ledger in no observable way.
   */
  function wireWithAwakeSince(store: LedgerStore, awakeSince: (plate: number) => number): void {
    ptyPaneKey.set('pty-1', PANE_KEY)
    wires.push(
      startRouterRuntime({
        store,
        runtime: makeRuntime({
          getTerminalHandleForPaneKey: (key: string) => (key === PANE_KEY ? 'term-1' : null),
          closeTerminal: async () => ({ closed: true, ptyKilled: true })
        }),
        awakeClock: { awakeSince, settled: () => true }
      })
    )
  }

  it('does not kill a run the wall clock says was silent all night', async () => {
    const { store, runId } = bootLedger()
    // The plate is the seeded run's last event; the machine slept through nearly all the wall gap
    // between it and now, so the clock says five awake minutes have passed since it.
    wireWithAwakeSince(store, () => 5 * MINUTE)
    await vi.advanceTimersByTimeAsync(MINUTE)
    await settle()
    // Mutation: hand the scans the wall `now` as the silence → the first pass after the wake stops
    // the run and writes `interrupted`, billing the attempt for the machine's sleep.
    expect(store.getRun(runId)?.state).toBe('running')
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'stalled')).toEqual([])
  })

  it('still alerts when the awake silence passes the threshold', async () => {
    const { store, runId } = bootLedger()
    wireWithAwakeSince(store, () => (SILENT_ALERT_MINUTES + 5) * MINUTE)
    await vi.advanceTimersByTimeAsync(MINUTE)
    await settle()
    // Mutation: skip the watchdog pass entirely after a wake → a run that really went quiet before
    // the sleep never gets the alert a person needed to see.
    expect(store.listProjectEvents('p1')).toMatchObject([{ kind: 'stalled', runId }])
    expect(store.getRun(runId)?.state).toBe('running')
  })
})

describe('startRouterRuntime and a dark wake (M4 §8.1 ruling)', () => {
  const MINUTE = 60_000

  /** A schedule with one due instant, and the router wired with a clock that answers `settled`. */
  function bootSchedule(settled: () => boolean): LedgerStore {
    const store = s.makeStore()
    s.state.store = store
    vi.spyOn(ledgerSingleton, 'getLedger').mockReturnValue(store)
    store.insertSchedule({
      id: 's1',
      projectId: 'p1',
      rrule: 'FREQ=DAILY;BYHOUR=9',
      text: '早报',
      parserVersion: SCHEDULE_PARSER_VERSION,
      nextAt: null,
      materializedUntil: null,
      createdAt: 1
    })
    store.rollOccurrences('p1', [{ scheduleId: 's1', at: s.NOW - MINUTE }])
    wires.push(
      startRouterRuntime({
        store,
        runtime: makeRuntime(),
        awakeClock: { awakeSince: () => 0, settled }
      })
    )
    return store
  }

  it('fires nothing while the machine is inside a dark wake', async () => {
    const store = bootSchedule(() => false)
    await vi.advanceTimersByTimeAsync(MINUTE)
    await settle()
    // Mutation: drop the `settled` wiring → the due instant fires inside the dark wake, and a run
    // starts only to be frozen when the machine sleeps again seconds later.
    expect(store.listOccurrences('s1').map((occurrence) => occurrence.state)).not.toContain('fired')
    expect(store.listTriggersByOrigin('p1', 'sched:s1')).toEqual([])
    expect(store.listDecisions()).toEqual([])
  })

  it('fires the same instant once the machine has settled', async () => {
    const store = bootSchedule(() => true)
    await vi.advanceTimersByTimeAsync(MINUTE)
    await settle()
    // Mutation: skip the schedule pass whenever a clock exists → a machine that never slept again
    // fires nothing at all.
    expect(store.listTriggersByOrigin('p1', 'sched:s1').length).toBeGreaterThan(0)
  })
})

describe('startRouterRuntime hands the clock-driven half its awake gate (M4 §8.1 ruling)', () => {
  it('gives the tick a gate that follows the clock', () => {
    const { store } = bootLedger()
    const tick = vi.spyOn(tickModule, 'startTick')
    let settled = false
    wires.push(
      startRouterRuntime({
        store,
        runtime: makeRuntime(),
        awakeClock: { awakeSince: () => 0, settled: () => settled }
      })
    )
    const gate = tick.mock.calls.at(-1)?.[0].settled
    // Mutation: drop the `settled` wiring → a due retry in a dark wake starts a run the schedule
    // pass would have refused, and the gate reads undefined.
    expect(gate?.()).toBe(false)
    settled = true
    expect(gate?.()).toBe(true)
  })
})

describe('startRouterRuntime and the GitHub poll (M4 §5.2)', () => {
  it('polls through the host runner when one is given, and never without one', async () => {
    const { store } = bootLedger()
    const calls: string[][] = []
    const runGh = async (args: readonly string[]) => {
      calls.push([...args])
      return { stdout: '[]' }
    }
    const polling = startRouterRuntime({
      store,
      runtime: makeRuntime(),
      github: {
        settings: () => ({
          enabled: true,
          watches: [{ projectId: 'p1', repo: 'acme/app', ci: false }]
        }),
        runGh
      }
    })
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    // Mutation: drop the `input.github` wiring → the host's runner is never reached.
    expect(calls.length).toBeGreaterThan(0)
    polling.dispose()

    const before = calls.length
    const quiet = startRouterRuntime({ store, runtime: makeRuntime() })
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    // A host that passed no poll must not poll: reaching every host with a default runner would
    // start calling GitHub for profiles that never asked for it.
    expect(calls.length).toBe(before)
    quiet.dispose()
  })
})

describe('run costs (M4 §9)', () => {
  // The open reservation a dispatch would have made for this run.
  function reserveRun(store: LedgerStore, runId: string): void {
    store.claimReservation({
      projectId: 'p1',
      runId,
      dayKey: localDayKey(Date.now()),
      estimatedUsd: 2,
      caps: { projectUsd: null, globalUsd: null },
      at: Date.now()
    })
  }

  it('prices a run from its attributed usage before the judgement settles it', async () => {
    const { store, runId } = bootLedger()
    reserveRun(store, runId)
    wire(store, makeRuntime(), async () => ({
      status: 'known',
      provider: 'claude',
      inputTokens: 900,
      outputTokens: 100,
      estimatedCostUsd: 3.5
    }))

    lifecycle.observeRunExit(exited)
    await settle()

    // Mutation: record after judging (or not at all) → settlement reads no row and keeps the $2.
    expect(store.getRunCost(runId)).toMatchObject({
      source: 'session',
      estimatedUsd: 3.5,
      inputTokens: 900,
      outputTokens: 100
    })
    expect(store.reservationOf(runId)).toMatchObject({
      estimatedUsd: 3.5,
      settledAt: expect.any(Number)
    })
    // Cost collection is not a gate on judging: the run still got its decision.
    expect(store.listDecisions().some((decision) => decision.runId === runId)).toBe(true)
  })

  it('leaves the reservation at its estimate when the usage is unavailable', async () => {
    const { store, runId } = bootLedger()
    reserveRun(store, runId)
    wire(store, makeRuntime(), async () => ({
      status: 'unavailable',
      provider: 'claude',
      inputTokens: null,
      outputTokens: null,
      estimatedCostUsd: null
    }))

    lifecycle.observeRunExit(exited)
    await settle()

    // Mutation: write an unavailable reading as a zero-dollar row → the day is charged nothing.
    expect(store.getRunCost(runId)).toBeNull()
    expect(store.reservationOf(runId)).toMatchObject({
      estimatedUsd: 2,
      settledAt: expect.any(Number)
    })
  })

  it('does not price a signaled exit, whose run is still open and still spending', async () => {
    const { store, runId } = bootLedger()
    const lookup = vi.fn(async () => ({
      status: 'known' as const,
      provider: 'claude',
      inputTokens: 1,
      outputTokens: 1,
      estimatedCostUsd: 1
    }))
    wire(store, makeRuntime(), lookup)

    lifecycle.observeRunExit({ id: 'pty-1', code: 0, cause: { kind: 'signaled', signal: 15 } })
    await settle()

    // Mutation: price every exit → a resumed session's later ending keeps this partial bill.
    expect(lookup).not.toHaveBeenCalled()
    expect(store.getRunCost(runId)).toBeNull()
    expect(store.getRun(runId)?.state).toBe('running')
  })
})

describe('startRouterRuntime places a folder project (M4 §7)', () => {
  it('dispatches into the directory the host resolves, not the workspace id', async () => {
    const folderPath = s.temporaryDirectory('steward-folder-')
    const store = s.makeStore()
    s.state.store = store
    vi.spyOn(ledgerSingleton, 'getLedger').mockReturnValue(store)
    store.upsertProject({
      id: 'p-folder',
      worktreeId: 'folder:abc',
      kind: 'folder',
      permissionLevel: 'standard'
    })
    wires.push(
      startRouterRuntime({
        store,
        runtime: makeRuntime(),
        folderPathOf: (id: string) => (id === 'abc' ? folderPath : null)
      } as Parameters<typeof startRouterRuntime>[0] & {
        folderPathOf: (id: string) => string | null
      })
    )
    const actions = getRouterActions()
    expect(actions).not.toBeNull()
    await actions?.submit({
      kind: 'message',
      id: 'm-folder',
      projectId: 'p-folder',
      text: 'fix the build'
    })
    await settle()

    const runs = store.listRuns()
    // Mutation: keep the drafter on `projectWorkingDirectory` while the dispatcher resolves → the
    // plan is refused (`draftPlan` null) and no run reaches the folder.
    expect(runs).toHaveLength(1)
    expect(runs[0]?.worktreeId).toBe('folder:abc')
    expect(runs[0]?.cwd.startsWith(`${folderPath}/.orca/steward/runs/`)).toBe(true)
  })

  it('refuses to place a folder project whose host cannot resolve it, instead of inventing a path', async () => {
    const store = s.makeStore()
    s.state.store = store
    vi.spyOn(ledgerSingleton, 'getLedger').mockReturnValue(store)
    store.upsertProject({
      id: 'p-folder',
      worktreeId: 'folder:abc',
      kind: 'folder',
      permissionLevel: 'standard'
    })
    wire(store)
    await getRouterActions()?.submit({
      kind: 'message',
      id: 'm-folder',
      projectId: 'p-folder',
      text: 'fix the build'
    })
    await settle()
    // Mutation: let the runner fall back to the raw id → `folder:abc/.orca/...` lands beside the app.
    expect(store.listRuns()).toEqual([])
  })
})

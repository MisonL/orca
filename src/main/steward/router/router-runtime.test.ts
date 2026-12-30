import { describe, expect, it, vi } from 'vitest'
import {
  PANE_KEY,
  bootLedger,
  disposedCount,
  exited,
  makeRuntime,
  ptyPaneKey,
  settle,
  stalledCard,
  stopRuntime,
  wire,
  wires
} from './router-runtime-test-support'
import type { LedgerStore } from '../ledger/store'
import * as lifecycle from '../run-lifecycle'
import * as s from './runner.test-support'
import { markDispatched, seedCard } from './runner-runs.test-support'
import * as stallWatchdog from '../watchdog/stall-watchdog'
import * as tickModule from './tick'
import * as reconcileModule from './reconcile-unjudged'
import * as lookModule from '../look/look-pass'
import * as routerActions from './router-actions'
import { getRouterActions } from './router-actions'
import { localDayKey } from '../budget/budget-plan'
import { createStopRun, projectWorkingDirectory, startRouterRuntime } from './router-runtime'
/**
 * The production wiring: the subscriber the exit fan-out calls, the process-wide ledger the reasoning
 * session and the dispatch run through, and a runtime that books a run instead of spawning one. The
 * exit goes through the real `observeRunExit`, so notification and close keep their real order, and
 * the real runner plus the real dispatch judge and start the replacement — nothing here substitutes
 * the router itself. Two modules are doubled: the reasoning session (no model is called) and the
 * pane map `stopRun` resolves the run's terminal handle through.
 */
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
      action: 'acknowledge'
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
    expect(disposedCount()).toBe(1)
    // R11-6: a disposed router is no longer the handle the IPC layer answers through.
    expect(getRouterActions()).toBeNull()
    // Nothing listens on the exit path any more: the fan-out still closes the run, but no judgement
    // is written for it, which is exactly what a disposed router must leave behind.
    lifecycle.observeRunExit(exited)
    await settle()
    expect(store.listDecisions()).toEqual([])
    // A second dispose is what a quit path after an explicit stop does; it must change nothing.
    expect(() => wiring.dispose()).not.toThrow()
    expect(disposedCount()).toBe(1)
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
      // ast-grep-ignore: test-no-wall-clock -- the fixture day key must equal the day the runtime computes from the real clock.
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
        // ast-grep-ignore: test-no-wall-clock -- the fixture day key must equal the day the runtime computes from the real clock.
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
      // ast-grep-ignore: test-no-wall-clock -- the fixture day key must equal the day the runtime computes from the real clock.
      dayKey: localDayKey(Date.now()),
      estimatedUsd: 2,
      caps: { projectUsd: null, globalUsd: null },
      // ast-grep-ignore: test-no-wall-clock -- the boot sweep ages reservations against the real clock; this claim starts four minutes behind it.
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

  it('keeps the look classifier waiting on the sweep boot does not await, then releases it', async () => {
    const { store } = bootLedger()
    let answer: (summary: {
      submitted: number
      skipped: number
      deferred: number
    }) => void = () => {}
    const sweeping = new Promise<{ submitted: number; skipped: number; deferred: number }>(
      (resolve) => {
        answer = resolve
      }
    )
    const sweep = vi.spyOn(reconcileModule, 'reconcileUnjudgedRuns').mockReturnValue(sweeping)
    const scan = vi.spyOn(lookModule, 'startLookScan').mockReturnValue(() => {})

    const runtime = startRouterRuntime({ store, runtime: makeRuntime(), lookAround: () => null })
    const input = scan.mock.calls[0]?.[0]
    // The pass that runs during boot must not read an unsettled look as a dead settlement: re-asking is
    // what the sweep does, and it is deliberately not awaited (§4.6's second arm).
    expect(input?.reconciled?.()).toBe(false)

    answer({ submitted: 0, skipped: 0, deferred: 0 })
    await settle()

    expect(input?.reconciled?.()).toBe(true)
    runtime.dispose()
    sweep.mockRestore()
    scan.mockRestore()
  })
})

/**
 * The router runtime's rulings that need a clock, a poll or a budget (M4 §5.2, §7, §8.1, §9): the
 * awake gate after sleep and dark wake, the GitHub poll, run costs and folder projects. Runs against
 * the real runner and dispatch; the session and pane map are doubles from the shared support module.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  PANE_KEY,
  bootLedger,
  exited,
  makeRuntime,
  ptyPaneKey,
  settle,
  wire,
  wires
} from './router-runtime-test-support'
import type { LedgerStore } from '../ledger/store'
import * as ledgerSingleton from '../ledger/ledger-singleton'
import * as lifecycle from '../run-lifecycle'
import * as s from './runner.test-support'
import { SILENT_ALERT_MINUTES, SILENT_STOP_MINUTES } from '../watchdog/watchdog-scan'
import { markDispatched } from './runner-runs.test-support'
import { SCHEDULE_PARSER_VERSION } from '../triggers/schedule-dialect'
import * as tickModule from './tick'
import * as observerModule from '../../agent-hooks/agent-tool-call-observer'
import { getRouterActions } from './router-actions'
import { localDayKey } from '../budget/budget-plan'
import { startRouterRuntime } from './router-runtime'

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

  it('gives the settlement a submit that reaches this router, so a proven kill gets judged', async () => {
    const { store, runId } = bootLedger()
    // The ownership gates the re-ask reads are the boot sweep's: without a dispatch decision behind
    // the run, the missing submit would look identical to a correctly wired one.
    markDispatched(store, runId)
    wireWithAwakeSince(store, () => (SILENT_STOP_MINUTES + 5) * MINUTE)
    await vi.advanceTimersByTimeAsync(MINUTE)
    await settle()

    expect(store.getRun(runId)?.state).toBe('failed')
    // Mutation: hand the scans `submit: async () => undefined` (router-runtime.ts) → the kill is
    // settled and nobody ever asks the router about it again. No other case reads what the runtime
    // passed into the scans, which is why this assertion lives at the runtime level.
    expect(
      store
        .listDecisions({ projectId: 'p1' })
        .map((decision) => decision.triggerId)
        .filter((triggerId) => triggerId.startsWith('run:'))
    ).toContain(`run:${runId}:pty-1:cause:watchdog-terminated`)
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

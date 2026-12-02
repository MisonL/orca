import { addAgentToolCallObserver } from '../../agent-hooks/agent-tool-call-observer'
import { ptyPaneKey } from '../../ipc/pty/pane/key-state'
import type { RuntimeTerminalClose } from '../../../shared/runtime-terminal-contracts'
import { dispatchTask, type StewardDispatchRuntime } from '../dispatch/dispatch-task'
import { budgetBasisFor } from '../budget/dollar-gate'
import { budgetPlanOf } from '../budget/budget-plan'
import type { RunUsageLookup } from '../budget/run-cost-from-usage'
import { reclaimDeadReservations } from '../budget/reclaim-reservations'
import type { StewardBudgetSettings } from '../../../shared/steward-settings-types'
import type { LedgerStore } from '../ledger/store'
import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import { buildRunEndedTrigger, setRunExitNotifier } from '../run-lifecycle'
import { notifyPreToolUse } from './pre-tool-use-wiring'
import { reconcileUnjudgedRuns, reportStalledClaims } from './reconcile-unjudged'
import { clearRouterActions, setRouterActions, stopImHost } from './router-actions'
import type { ImWriteBackHost } from './router-actions'
import { createRouterRunner, type RouterRunner } from './runner'
import { projectCwdOf, projectDirectoryOf, type FolderPathLookup } from './project-directory'
import { recordRunCostAtEnd } from './run-end-cost'
import { createRouterSession } from './router-session'
import { buildSnapshot } from './snapshot'
import type { StopAdmission } from '../watchdog/stop-and-settle'
import { startProgressScan } from '../watchdog/progress-watchdog'
import { startWatchdogScan } from '../watchdog/stall-watchdog'
import { startTick } from './tick'
import type { GithubPollHost } from '../triggers/github-adapter'
import { startTriggerScans } from './router-runtime-trigger-scans'
import { recoverPendingImDeliveries } from '../triggers/im/im-deliver'
import { getSystemAwakeClock, WAKE_SETTLE_MS, type AwakeClock } from '../../power/awake-clock'

/**
 * How old a claim must be before boot treats it as a dead process's leftover (§5.1「崩溃后孤儿占位」).
 * The reclaim itself only deletes claims whose run is no longer in flight and is not waiting for a
 * person or a judgement, so the age is a margin against a clock that stepped, not the safety check.
 */
const ORPHAN_CLAIM_AGE_MS = 60 * 60 * 1000

/**
 * The router in production (design §2.1): one place that turns the four facts the ledger produces —
 * an exit, a minute passing, a run falling silent, a tool call — into judgements, and the judgements'
 * three outside effects into the ledger and the host.
 *
 * Nothing here is durable on purpose: the ledger holds every claim and conclusion, so a process that
 * stops and starts again re-wires the same sources and redelivered triggers settle what they already
 * settled.
 */

export type RouterRuntimeInput = {
  store: LedgerStore
  runtime: StewardDispatchRuntime
  /**
   * Where the dollar budget comes from (M4 §9): read afresh on every dispatch, so a settings change
   * takes effect on the next judgement without restarting the router. Absent means no budget — the
   * hosts always pass their reader, and a reader that answers "nothing configured" is what turns the
   * gate off.
   */
  budgetSettings?: () => StewardBudgetSettings | null | undefined
  /**
   * Where an ended run's attributed cost comes from (M4 §9). Only a host that holds transcript
   * scanners passes one; a host without them records no cost row and the reservation settles at its
   * estimate, which the design states as the daemon form's fallback.
   */
  runUsage?: RunUsageLookup
  /**
   * The machine's awake clock (M4 §8.1 ruling): the watchdogs and the clock-driven work measure in
   * awake time — sleeps are subtracted from silence, and a dark wake starts nothing. Defaults to the
   * process-wide clock; a test injects its own.
   */
  awakeClock?: Pick<AwakeClock, 'awakeSince' | 'settled'>
  /**
   * How a host places a folder workspace, whose ledger id is `folder:<workspace id>` and carries no
   * path (§7's folder projects). The desktop reads its profile; a host without an answer leaves the
   * lookup out, and folder projects then refuse instead of running in a path made of the id. Git
   * worktree ids never need this: their own `<repoId>::<path>` carries the directory.
   */
  folderPathOf?: FolderPathLookup
  /**
   * The GitHub poll (M4 §5.2). Absent means no polling at all: a host that does not say where its
   * settings are and how to reach `gh` must not start calling GitHub on its own. A settings reader
   * that answers "no block" is the normal off switch, read on every pass.
   */
  github?: GithubPollHost
  /** M4 §5.3 7H: the IM write-back half the host started; absent means this host has no IM. */
  im?: ImWriteBackHost
}

/** What a stop asks of the runtime: the pane's handle, and the close that takes it back. */
export type StopRuntime = Pick<
  StewardDispatchRuntime,
  'closeTerminal' | 'getTerminalHandleForPaneKey'
> & {
  getTerminalHandleForPaneKey(paneKey: string): string | null
}

/**
 * The handle lookup the stop needs, refused loudly when the runtime has none: a runtime without it
 * could never stop a run, and swallowing that would turn every stop into an unexplained failure.
 */
function handleLookupOf(
  runtime: StewardDispatchRuntime
): StopRuntime['getTerminalHandleForPaneKey'] {
  const lookup = runtime.getTerminalHandleForPaneKey
  if (lookup === undefined) {
    throw new Error('steward router needs the runtime’s getTerminalHandleForPaneKey to stop runs')
  }
  return (paneKey) => lookup.call(runtime, paneKey)
}

/** A minute is also the tick's unit, so one timer serves both the clock pass and the stall scan. */
const STALL_SCAN_INTERVAL_MS = 60_000

/**
 * The directory a project's work happens in: `project-directory` reads both workspace shapes, and a
 * host with no folder lookup leaves a folder project unplaced rather than guessing a path from its id.
 */
export function projectWorkingDirectory(store: LedgerStore, projectId: string): string | null {
  return projectCwdOf(store, projectId)
}

/**
 * The runtime's stop channel, by run id. A run records a pty and never a handle, so the handle is
 * found the way the view finds one — pty → pane key → the runtime's terminal — and a run that cannot
 * be mapped answers `failed` rather than closing something that happens to be named like its pty.
 *
 * The close's own answer is kept (M4 C-M4-22): `closeTerminal` returning does not prove the process
 * died, so `stopRunDetailed` hands back whatever the host said, and `createStopRun` folds it into the
 * three-way answer `stop-run` has always used (`finished` unless the host proved a kill).
 *
 * No handle does not prove the run is still there: the terminal the run held can be gone already,
 * and then reading the run again is what says so. Only a run still in flight after that read is a
 * stop the runtime refused.
 */
export type RuntimeStop =
  | { stopped: true; close: RuntimeTerminalClose }
  | { stopped: false; kind: 'already-ended' | 'failed' }

export function createStopRunDetailed(
  store: LedgerStore,
  runtime: StopRuntime
): (runId: string) => Promise<RuntimeStop> {
  return async (runId) => {
    const run = store.getRun(runId)
    if (run === null || !IN_FLIGHT_RUN_STATES.has(run.state)) {
      return { stopped: false, kind: 'already-ended' }
    }
    const paneKey = run.ptyId === '' ? undefined : ptyPaneKey.get(run.ptyId)
    const handle = paneKey === undefined ? null : runtime.getTerminalHandleForPaneKey(paneKey)
    if (handle === null) {
      if (!inFlight(store, runId)) {
        return { stopped: false, kind: 'already-ended' }
      }
      console.error(
        `[steward] stop-run ${runId}: pty ${run.ptyId} maps to no terminal handle, and the run is still in flight`
      )
      return { stopped: false, kind: 'failed' }
    }
    try {
      const closed = await runtime.closeTerminal(handle)
      return { stopped: true, close: closeOf(handle, closed) }
    } catch (error) {
      // A terminal that left the layout between the lookup and the close is the run being gone, not
      // the runtime refusing; anything else is a stop that did not happen.
      if (
        error instanceof Error &&
        error.message === STALE_HANDLE_MESSAGE &&
        !inFlight(store, runId)
      ) {
        return { stopped: false, kind: 'already-ended' }
      }
      console.error(`[steward] stop-run ${runId}: closing ${handle} failed:`, error)
      return { stopped: false, kind: 'failed' }
    }
  }
}

/**
 * The close a runtime answered with, in the contract's shape. A host that answers nothing at all
 * cannot be read as a kill: the verdict is left unset, which the settlement treats as unverifiable.
 */
function closeOf(handle: string, closed: unknown): RuntimeTerminalClose {
  if (typeof closed === 'object' && closed !== null && 'ptyKilled' in closed) {
    return closed as RuntimeTerminalClose
  }
  return { handle, tabId: '', ptyKilled: false }
}

/** The three-way answer `stop-run` has always used, computed from the detailed one. */
export function createStopRun(
  store: LedgerStore,
  runtime: StopRuntime
): (runId: string) => Promise<'stopped' | 'already-ended' | 'failed'> {
  const detailed = createStopRunDetailed(store, runtime)
  return async (runId) => {
    const answer = await detailed(runId)
    return answer.stopped ? 'stopped' : answer.kind
  }
}

/** The host's close, in the terms the settlement reads: whether a kill was proven, and its verdict. */
function admissionOf(close: RuntimeTerminalClose): StopAdmission {
  if (close.ptyKilled) {
    return { stopped: true, ptyKilled: true }
  }
  return {
    stopped: true,
    ptyKilled: false,
    ...(close.ptyStopVerdict === undefined ? {} : { ptyStopVerdict: close.ptyStopVerdict })
  }
}

/** The runtime's error for a handle whose pane left the layout (`session-tabs/main-handle-close.ts`). */
const STALE_HANDLE_MESSAGE = 'terminal_handle_stale'

/** Whether the ledger still holds the run open; a run it no longer holds is not in flight either. */
function inFlight(store: LedgerStore, runId: string): boolean {
  return IN_FLIGHT_RUN_STATES.has(store.getRun(runId)?.state ?? 'finished')
}

/** Wire the router to the ledger and the host; the returned handle stops every subscription. */
export function startRouterRuntime(input: RouterRuntimeInput): { dispose(): void } {
  const { store, runtime } = input
  const awakeClock = input.awakeClock ?? getSystemAwakeClock()
  // Before anything is wired: a runtime that cannot answer the lookup can never stop a run, and
  // discovering that on the person's first stop is worse than the boot logging it now.
  const handleLookup = handleLookupOf(runtime)
  const folderPathOf = input.folderPathOf
  const session = createRouterSession({
    cwdForProject: (projectId) =>
      folderPathOf === undefined
        ? projectWorkingDirectory(store, projectId)
        : projectCwdOf(store, projectId, folderPathOf),
    // A run names no project; its task does, and a task or run the ledger no longer holds is no
    // directory at all.
    projectOfRun: (runId) => {
      const taskId = store.getRun(runId)?.taskId
      if (taskId === undefined) {
        return null
      }
      return store.listTasks().find((task) => task.id === taskId)?.projectId ?? null
    }
  })
  const stopRuntime = {
    closeTerminal: (handle: string) => runtime.closeTerminal(handle),
    getTerminalHandleForPaneKey: handleLookup
  }
  const runner: RouterRunner = createRouterRunner({
    store,
    snapshot: (trigger) => buildSnapshot(store, trigger, Date.now()),
    draftPlan: session.draftPlan,
    acceptance: session.acceptance,
    // The input already names the workspace and cwd: the runner read them off the project and run
    // rows, so all this adds is where to start the process. A folder id carries no path, so the
    // same host lookup the drafter uses is what places its per-task workspaces.
    ...(folderPathOf === undefined
      ? {}
      : {
          projectDirectory: (worktreeId: string) => projectDirectoryOf(worktreeId, folderPathOf)
        }),
    dispatch: (task) => dispatchTask({ ...task, runtime }),
    stopRun: createStopRun(store, stopRuntime),
    // §9's $ caps, read per dispatch so a settings change lands on the next judgement. Absent
    // (tests, a host with no settings) means no dollar gate: the run counts remain the only limit.
    ...(input.budgetSettings === undefined
      ? {}
      : { budget: (now: number) => budgetPlanOf(input.budgetSettings?.(), now) }),
    ...(input.im === undefined ? {} : { writeBackAnswer: input.im.writeBackAnswer })
  })

  // Every step below is a subscription, and each one is undone by `teardown`. A wiring that throws
  // partway must leave nothing attached: the caller has no handle for it, so nothing would ever stop
  // the timers or clear the notifier, and a second boot would stack a second set on top.
  const undo: (() => void)[] = []
  const teardown = (): void => {
    // The host started ingress; stopping the router is the moment the process stops judging, so it
    // must also stop sending.
    stopImHost(input.im)
    for (const step of undo.toReversed()) {
      try {
        step()
      } catch (error) {
        console.error('[steward] a router teardown step failed:', error)
      }
    }
  }
  try {
    // Every matching run gets its own call, before anything is closed, so the judgement sees it ended.
    // The undo goes in before the call for the same reason every other step does: if the install
    // itself throws, a notifier may already be in place, and it is the one thing the caller can
    // never reach.
    undo.push(() => setRunExitNotifier(null))
    setRunExitNotifier((run, exit) => {
      const submit = (): void => {
        void runner.submit(buildRunEndedTrigger(run, exit)).catch((error: unknown) => {
          console.error('[steward] run-ended trigger submission failed:', error)
        })
      }
      const runUsage = input.runUsage
      if (runUsage === undefined) {
        submit()
        return
      }
      // §9: the bill is written before the judgement that settles it — settlement reads
      // `steward_run_costs` in its own transaction, so a row arriving later would be missed.
      void recordRunCostAtEnd(store, run, exit, runUsage).finally(submit)
    })
    undo.push(
      startTick({
        projects: () => store.listProjects(),
        submit: runner.submit,
        now: Date.now,
        // The clock-driven half starts nothing inside a dark wake either (M4 §8.1 ruling, codex
        // review): a deferred dispatch whose retry time arrived is a new run, and a run started in a
        // dark wake is frozen seconds later. The minute's bookkeeping waits for the next settled tick.
        settled: () => awakeClock.settled(WAKE_SETTLE_MS)
      })
    )
    // The clock-driven trigger sources (M4 §5.4 schedules, §5.2 GitHub) behind one teardown: both go
    // through the same runner so a schedule and an external event cannot be judged at once, and both
    // read this build's capability set (C-M4-21) — a missing guarantee records and refuses, never
    // dispatches.
    undo.push(
      startTriggerScans({
        store,
        submit: (trigger) => runner.submit(trigger),
        settled: () => awakeClock.settled(WAKE_SETTLE_MS),
        ...(input.github === undefined ? {} : { github: input.github }),
        ...(input.im === undefined ? {} : { notifyScheduleFired: input.im.notifyScheduleFired })
      })
    )
    const stallTimer = setInterval(() => {
      try {
        // One minute, one pass: the silent judge and the stuck judge decide from the same instant,
        // so a run cannot be "silent" to one and "progressing" to the other in the same sweep.
        // A host that cannot stop a run cannot be a watchdog: it would write `watchdog-terminated` and
        // then leave the process running, which reads to every reader as "the watchdog did nothing".
        // The two scans answer that by having no stop to call.
        const now = Date.now()
        // §9's router heartbeat: the reservations of runs still in flight are renewed, so a live run
        // is never mistaken for an orphan, and then the ones whose beat stopped are closed at their
        // priced cost, or at what they reserved. The order is the point — a blanket beat before the
        // sweep would renew the
        // dead rows too and no orphan would ever be recognised. Both run before the scans: a run the
        // watchdog is about to stop keeps its reservation until its own ending settles it, and a
        // closed ledger throws into the catch below — the next minute is the retry.
        store.heartbeatReservations(now)
        reclaimDeadReservations(store, now)
        // The detailed stop is what the watchdogs need: "the close returned" is not "the process
        // died" (C-M4-22), so the host's own verdict is what decides whether anything is written.
        const detailed = createStopRunDetailed(store, stopRuntime)
        const stopRun = async (runId: string): Promise<StopAdmission> => {
          const answer = await detailed(runId)
          return answer.stopped ? admissionOf(answer.close) : { stopped: false, kind: answer.kind }
        }
        for (const scan of [startWatchdogScan, startProgressScan]) {
          // The silence each scan judges is awake milliseconds between a plate and now (M4 §8.1
          // ruling): a laptop's overnight sleep neither alerts nor kills a run that was in flight
          // through it, while events keep their wall timestamps.
          scan({ store, now, awakeSince: (wall) => awakeClock.awakeSince(wall), stopRun }).catch(
            (error: unknown) => {
              // A rejected scan would otherwise surface as an unhandled rejection in the main process;
              // the next minute re-reads the same ledger, so nothing is lost by dropping this pass.
              console.error('[steward] a watchdog pass failed:', error)
            }
          )
        }
      } catch (error) {
        // A closed ledger throws here; letting it escape the interval would reach the main-process
        // guard, and the next minute is the retry.
        console.error('[steward] stall scan failed:', error)
      }
    }, STALL_SCAN_INTERVAL_MS)
    // Registered before `unref` for the same reason every step registers its undo first: whoever
    // will stop this timer must be in the stack before anything else can fail.
    undo.push(() => clearInterval(stallTimer))
    stallTimer.unref()
    undo.push(addAgentToolCallObserver(notifyPreToolUse))
  } catch (error) {
    teardown()
    session.dispose()
    throw error
  }

  // Every subscription is in place, so this router is the one a person's message and answers reach.
  // Registered after the wiring, never before: a start that threw above would otherwise leave the
  // IPC layer holding a runner whose timers and exit subscriber were rolled back.
  setRouterActions(runner)

  // §9's basis is a fact about this host's wiring, not about a judgement: record it now that the
  // router is really the one judging, so a viewer process — which cannot see the owner's scanner —
  // can repeat it instead of guessing. A takeover overwrites it, because the fact belongs to
  // whoever judges now. Never fatal: a ledger that cannot take this row still judges.
  try {
    store.setBudgetBasis(budgetBasisFor(input.runUsage !== undefined), Date.now())
  } catch (error) {
    console.error('[steward] could not record the budget basis; viewers will not claim one:', error)
  }

  // The last step of the boot, and the only one not a subscription: runs the exit fan-out closed
  // while there was no router to hear it — a crash before this function ran, a notifier that threw —
  // are asked again here, through the same trigger the live path would have sent (`runner.submit`
  // dedupes on its id, so a run already judged costs one claim lookup, not a second judgement).
  //
  // Deliberately not awaited: boot must not wait on a chain of judgements, and the runner is
  // one-at-a-time anyway, so awaiting would only delay everything else the process wants to do.
  // Deliberately not fatal: a failed sweep loses nothing the ledger did not already lose, and the
  // next start retries it.
  // Before the sweep, and never fatally: a claim that was claimed and never settled is the one thing
  // a person can only learn from the ledger, so it is written as a card now rather than left in a log.
  try {
    reportStalledClaims({ store, now: Date.now() })
  } catch (error) {
    console.error('[steward] could not report claims that never settled:', error)
  }

  // Claims a dead process left behind are freed before the sweep re-judges anything: a leftover claim
  // on an object whose task is gone would merge every future event into nothing (§5.1). Never fatal —
  // the next boot retries, and the reclaim only touches claims no live run owns.
  try {
    const reclaimed = store.reclaimOriginClaims(Date.now() - ORPHAN_CLAIM_AGE_MS)
    if (reclaimed > 0) {
      console.info(
        `[steward] reclaimed ${String(reclaimed)} origin claim(s) left by a dead process`
      )
    }
  } catch (error) {
    console.error('[steward] could not reclaim orphaned origin claims:', error)
  }

  // §9's dead reservations, closed **before the first heartbeat of this process**: a row left by a
  // dead owner stops being refreshed the moment it dies, and this boot's minute timer would renew it
  // forever if the sweep ran after that. Never fatal — the next boot retries.
  try {
    const reclaimedUsd = reclaimDeadReservations(store, Date.now())
    if (reclaimedUsd > 0) {
      console.info(
        `[steward] reclaimed ${String(reclaimedUsd)} budget reservation(s) left by a dead process`
      )
    }
  } catch (error) {
    console.error('[steward] could not reclaim orphaned budget reservations:', error)
  }

  // Resubmit IM deliveries recorded before the router took them: a stable trigger id makes the
  // replay idempotent. Never fatal — what fails stays pending for the next boot.
  void recoverPendingImDeliveries({ store, submit: (trigger) => runner.submit(trigger) }).catch(
    (error: unknown) => {
      console.error('[steward] IM trigger recovery failed:', error)
    }
  )

  void reconcileUnjudgedRuns({ store, router: runner }).then(
    (summary) => {
      if (summary.submitted > 0 || summary.skipped > 0 || summary.deferred > 0) {
        console.info(
          `[steward] boot reconciliation: ${String(summary.submitted)} ended run(s) re-judged, ${String(summary.skipped)} not the router's to judge, ${String(summary.deferred)} left for the next start`
        )
      }
    },
    (error: unknown) => {
      console.error('[steward] boot reconciliation failed:', error)
    }
  )

  let disposed = false
  return {
    dispose(): void {
      if (disposed) {
        return
      }
      disposed = true
      // Identity-scoped: a runtime that already handed the process to a newer one on boot must not
      // clear that newer handle when the old one is finally stopped.
      clearRouterActions(runner)
      teardown()
      session.dispose()
    }
  }
}

import { addAgentToolCallObserver } from '../../agent-hooks/agent-tool-call-observer'
import { ptyPaneKey } from '../../ipc/pty/pane/key-state'
import { dispatchTask, type StewardDispatchRuntime } from '../dispatch/dispatch-task'
import type { LedgerStore } from '../ledger/store'
import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import { buildRunEndedTrigger, setRunExitNotifier } from '../run-lifecycle'
import { notifyPreToolUse } from './pre-tool-use-wiring'
import { createRouterRunner, type RouterRunner } from './runner'
import { createRouterSession } from './router-session'
import { buildSnapshot } from './snapshot'
import { startStallScan } from './stall-scan'
import { startTick } from './tick'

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
}

/** A minute is also the tick's unit, so one timer serves both the clock pass and the stall scan. */
const STALL_SCAN_INTERVAL_MS = 60_000

/**
 * The directory a project's work happens in: the path half of Orca's workspace id
 * (`<repoId>::<path>`), which is the same split `runner-dispatch`'s `workspaceOf` makes for the
 * project's own runs. An id without the separator names no path, and a guess here would point the
 * router's own session at whatever the id happens to look like.
 */
export function projectWorkingDirectory(store: LedgerStore, projectId: string): string | null {
  const worktreeId = store.getProject(projectId)?.worktreeId
  if (worktreeId === undefined) {
    return null
  }
  const separator = worktreeId.lastIndexOf('::')
  return separator === -1 ? null : worktreeId.slice(separator + 2)
}

/**
 * The runtime's stop channel, by run id. A run records a pty and never a handle, so the handle is
 * found the way the view finds one — pty → pane key → the runtime's terminal — and a run that cannot
 * be mapped answers `failed` rather than closing something that happens to be named like its pty.
 */
export function createStopRun(
  store: LedgerStore,
  runtime: StewardDispatchRuntime
): (runId: string) => Promise<'stopped' | 'already-ended' | 'failed'> {
  return async (runId) => {
    const run = store.getRun(runId)
    if (run === null || !IN_FLIGHT_RUN_STATES.has(run.state)) {
      return 'already-ended'
    }
    const paneKey = run.ptyId === '' ? undefined : ptyPaneKey.get(run.ptyId)
    const handle =
      paneKey === undefined
        ? null
        : ((
            runtime as Partial<{ getTerminalHandleForPaneKey(k: string): string | null }>
          ).getTerminalHandleForPaneKey?.(paneKey) ?? null)
    if (handle === null) {
      return 'failed'
    }
    try {
      await runtime.closeTerminal(handle)
      return 'stopped'
    } catch {
      return 'failed'
    }
  }
}

/** Wire the router to the ledger and the host; the returned handle stops every subscription. */
export function startRouterRuntime(input: RouterRuntimeInput): { dispose(): void } {
  const { store, runtime } = input
  const session = createRouterSession({
    cwdForProject: (projectId) => projectWorkingDirectory(store, projectId),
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
  const runner: RouterRunner = createRouterRunner({
    store,
    snapshot: (trigger) => buildSnapshot(store, trigger, Date.now()),
    draftPlan: session.draftPlan,
    acceptance: session.acceptance,
    // The input already names the workspace and cwd: the runner read them off the project and run
    // rows, so all this adds is where to start the process.
    dispatch: (task) => dispatchTask({ ...task, runtime }),
    stopRun: createStopRun(store, runtime)
  })

  // Every matching run gets its own call, before anything is closed, so the judgement sees it ended.
  setRunExitNotifier((run, exit) => {
    void runner.submit(buildRunEndedTrigger(run, exit)).catch((error: unknown) => {
      console.error('[steward] run-ended trigger submission failed:', error)
    })
  })
  const stopTick = startTick({
    projects: () => store.listProjects(),
    submit: runner.submit,
    now: Date.now
  })
  const stallTimer = setInterval(() => {
    try {
      startStallScan({ store, now: Date.now() })
    } catch (error) {
      // A closed ledger throws here; letting it escape the interval would reach the main-process
      // guard, and the next minute is the retry.
      console.error('[steward] stall scan failed:', error)
    }
  }, STALL_SCAN_INTERVAL_MS)
  stallTimer.unref()
  const stopObservingTools = addAgentToolCallObserver(notifyPreToolUse)

  let disposed = false
  return {
    dispose(): void {
      if (disposed) {
        return
      }
      disposed = true
      stopTick()
      clearInterval(stallTimer)
      setRunExitNotifier(null)
      stopObservingTools()
      session.dispose()
    }
  }
}

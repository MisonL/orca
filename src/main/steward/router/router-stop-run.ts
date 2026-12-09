import { ptyPaneKey } from '../../ipc/pty/pane/key-state'
import type { RuntimeTerminalClose } from '../../../shared/runtime-terminal-contracts'
import type { StewardDispatchRuntime } from '../dispatch/dispatch-task'
import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import type { LedgerStore } from '../ledger/store'
import type { StopAdmission } from '../watchdog/stop-and-settle'

/**
 * The runtime's stop channel (M4 C-M4-22), kept apart from the router's wiring so the watchdogs and
 * the look pass fold a host close the same way. A run records a pty and never a handle, so the
 * handle is found the way the view finds one — pty → pane key → the runtime's terminal — and a run
 * that cannot be mapped answers `failed` rather than closing something named like its pty.
 */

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
export function handleLookupOf(
  runtime: StewardDispatchRuntime
): StopRuntime['getTerminalHandleForPaneKey'] {
  const lookup = runtime.getTerminalHandleForPaneKey
  if (lookup === undefined) {
    throw new Error('steward router needs the runtime’s getTerminalHandleForPaneKey to stop runs')
  }
  return (paneKey) => lookup.call(runtime, paneKey)
}

/**
 * The close's own answer (M4 C-M4-22) is kept: `closeTerminal` returning does not prove the process
 * died, so the detailed stop hands back whatever the host said, and `createStopRun` folds it into
 * the three-way answer `stop-run` has always used (`finished` unless the host proved a kill).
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
export function admissionOf(close: RuntimeTerminalClose): StopAdmission {
  if (close.ptyKilled) {
    return { stopped: true, ptyKilled: true }
  }
  return {
    stopped: true,
    ptyKilled: false,
    ...(close.ptyStopVerdict === undefined ? {} : { ptyStopVerdict: close.ptyStopVerdict })
  }
}

/** The stop the watchdogs and the look pass hand to a settlement: the detailed close, admitted. */
export function detailedStopOf(
  store: LedgerStore,
  runtime: StopRuntime
): (runId: string) => Promise<StopAdmission> {
  const detailed = createStopRunDetailed(store, runtime)
  return async (runId) => {
    const answer = await detailed(runId)
    return answer.stopped ? admissionOf(answer.close) : { stopped: false, kind: answer.kind }
  }
}

/** The runtime's error for a handle whose pane left the layout (`session-tabs/main-handle-close.ts`). */
const STALE_HANDLE_MESSAGE = 'terminal_handle_stale'

/** Whether the ledger still holds the run open; a run it no longer holds is not in flight either. */
function inFlight(store: LedgerStore, runId: string): boolean {
  return IN_FLIGHT_RUN_STATES.has(store.getRun(runId)?.state ?? 'finished')
}

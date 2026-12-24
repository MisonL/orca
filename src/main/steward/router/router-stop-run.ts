import { ptyPaneKey } from '../../ipc/pty/pane/key-state'
import {
  PANELESS_STOP_WAIT_MS,
  type RuntimePtyStopVerdict
} from '../../runtime/pty-stop-without-pane'
import type { RuntimeTerminalClose } from '../../../shared/runtime-terminal-contracts'
import { sliceAtCodeUnitLimit } from '../../../shared/surrogate-safe-text-slice'
import type { StewardDispatchRuntime } from '../dispatch/dispatch-task'
import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import type { LedgerStore } from '../ledger/store'
import type { StopAdmission } from '../watchdog/stop-and-settle'

/**
 * The runtime's stop channel (M4 C-M4-22), kept apart from the router's wiring so the watchdogs and
 * the look pass fold a host close the same way. A run records a pty and never a handle, so the
 * handle is found the way the view finds one — pty → pane key → the runtime's terminal. A run whose
 * pane is gone is stopped by the id it does record (§4.9), and a run the host can name no process for
 * answers `failed` rather than closing something that only looks like its pty.
 */

/** What a stop asks of the runtime: the pane's handle, and the close that takes it back. */
export type StopRuntime = Pick<
  StewardDispatchRuntime,
  'closeTerminal' | 'getTerminalHandleForPaneKey' | 'stopPtyById'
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

/**
 * One stop per run at a time (M5 §4.9, review P2-2): a pane-less stop can wait out the whole 10 s
 * deadline, and a second caller — the other watchdog in the same minute, a person's Stop, the next
 * pass — can arrive for the same run while it waits. The later caller joins the stop in flight
 * instead of asking the host again: two asks would run two `markPtyStopRequested` calls whose
 * `finally` blocks clear each other's closing mark, and two settlements racing for one run could
 * retract each other's termination record. Keyed by the runtime object because that is what one
 * wiring shares across the human, look and watchdog channels; the entry is gone once it answers.
 */
const stopsInFlight = new WeakMap<StopRuntime, Map<string, Promise<RuntimeStop>>>()

export function createStopRunDetailed(
  store: LedgerStore,
  runtime: StopRuntime
): (runId: string) => Promise<RuntimeStop> {
  return (runId) => {
    const existing = stopsInFlight.get(runtime)
    const byRun = existing ?? new Map<string, Promise<RuntimeStop>>()
    if (existing === undefined) {
      stopsInFlight.set(runtime, byRun)
    }
    const joined = byRun.get(runId)
    if (joined !== undefined) {
      return joined
    }
    const tracked = stopDetailedOnce(store, runtime, runId).finally(() => {
      byRun.delete(runId)
    })
    byRun.set(runId, tracked)
    return tracked
  }
}

async function stopDetailedOnce(
  store: LedgerStore,
  runtime: StopRuntime,
  runId: string
): Promise<RuntimeStop> {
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
    const reclaimed = await panelessStopOf(runtime, runId, run.ptyId)
    if (reclaimed !== null) {
      return reclaimed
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

/**
 * The stop for a run whose terminal left its pane (M5 §4.9, D-M5-10): the process is still nameable by
 * its id, and the host's three verdicts fold into the shapes the settlement already speaks. `null` is
 * a host that cannot answer — no such method, no recorded id, or a request that never went out — and
 * then the caller keeps its loud refusal, because reporting a stop that did not happen is how a
 * replacement starts beside a live worker.
 */
async function panelessStopOf(
  runtime: StopRuntime,
  runId: string,
  ptyId: string
): Promise<RuntimeStop | null> {
  const stopPty = runtime.stopPtyById
  if (stopPty === undefined || ptyId === '') {
    return null
  }
  let verdict: RuntimePtyStopVerdict | null
  try {
    verdict = await stopPty.call(runtime, ptyId, Date.now() + PANELESS_STOP_WAIT_MS)
  } catch (error) {
    console.error(`[steward] stop-run ${runId}: asking for pty ${ptyId} failed:`, error)
    return null
  }
  if (verdict === null) {
    return null
  }
  // Only the three verdicts fold into a settlement. Anything else is a host that broke its own
  // contract without answering — a refusal like `null`, never a close admitted with an invented verdict.
  if (verdict !== 'killed' && verdict !== 'live' && verdict !== 'unverifiable') {
    return null
  }
  console.warn(`[steward] stop-run ${runId}: pty ${ptyId} stopped without a pane: ${verdict}`)
  if (verdict === 'killed') {
    return {
      stopped: true,
      close: { handle: '', tabId: '', ptyKilled: true, ptyStopReason: 'paneless-pty-stop:killed' }
    }
  }
  return {
    stopped: true,
    close: {
      handle: '',
      tabId: '',
      ptyKilled: false,
      ptyStopVerdict: verdict,
      ptyStopReason: `paneless-pty-stop:${verdict}`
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
    if (!answer.stopped) {
      return answer.kind
    }
    // A host that proved the process alive did not stop it. This channel is what a person's "Stop"
    // answer consumes, and `runner-human` settles the run and closes the card on `stopped` — reading a
    // live process as stopped would retire the only thing still asking about it (M5 §4.9).
    if (answer.close.ptyStopVerdict === 'live') {
      console.error(
        `[steward] stop-run ${runId}: pty ${store.getRun(runId)?.ptyId ?? ''} is still running; it was not stopped`
      )
      return 'failed'
    }
    return 'stopped'
  }
}

/**
 * The host's close, in the terms the settlement reads: whether a kill was proven, its verdict, and the
 * sentence the host gave about the process (M5 §4.9, D-M5-12). An answer that is missing, empty or not
 * text is normalized to **no field at all**: the settlement is what turns a present field into ledger
 * text, so "the host said nothing" is the one thing it must not have two spellings of.
 */
export function admissionOf(close: RuntimeTerminalClose): StopAdmission {
  const carried = carriedReasonOf(close)
  if (close.ptyKilled) {
    return { stopped: true, ptyKilled: true, ...carried }
  }
  return {
    stopped: true,
    ptyKilled: false,
    ...(close.ptyStopVerdict === undefined ? {} : { ptyStopVerdict: close.ptyStopVerdict }),
    ...carried
  }
}

/**
 * How much of a host's sentence the ledger keeps (batch-97 review P3-4). The text is whatever the owning
 * host answered — a paired or remote receipt is external input with no bound of its own — so without a
 * ceiling one misbehaving host could grow every ledger row this process stops. A person's own dismissal
 * note is never cut (M5 §4.10): this bound is for machine evidence only.
 */
export const PTY_STOP_REASON_MAX_CHARS = 512

function carriedReasonOf(close: RuntimeTerminalClose): { ptyStopReason?: string } {
  const reason = close.ptyStopReason
  if (typeof reason !== 'string' || reason === '') {
    return {}
  }
  return { ptyStopReason: boundReasonText(reason) }
}

/**
 * Keep the sentence inside the ceiling. The cut lands on a character boundary: a raw code-unit slice
 * can split an astral character and leave half of one in the row, which reads back as a replacement
 * character rather than as what the host said (batch-97 delta review P3).
 */
function boundReasonText(reason: string): string {
  if (reason.length <= PTY_STOP_REASON_MAX_CHARS) {
    return reason
  }
  return `${sliceAtCodeUnitLimit(reason, PTY_STOP_REASON_MAX_CHARS - 3)}...`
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

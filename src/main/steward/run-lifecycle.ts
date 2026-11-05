import type { TerminalExitCause } from '../../shared/terminal/pty/lifecycle/terminal-exit-cause'
import { getLedger } from './ledger/ledger-singleton'
import type { LedgerStore } from './ledger/store'
import type { RunState } from './ledger/types'

/**
 * What an exiting daemon PTY reports that the ledger cares about. A structural subset of the
 * provider's exit payload, so the observer can be handed to the provider directly and tested
 * without one.
 */
export type RunExitFacts = {
  /** The daemon session that exited; runs are matched on the pty id they recorded. */
  id: string
  code: number
  incarnationId?: string
  cause?: TerminalExitCause
}

/** Where exit events come from: the local PTY provider in production, a hand-driven list in tests. */
export type RunExitListener = (exit: RunExitFacts) => void
export type RunExitSource = { onExit(listener: RunExitListener): () => void }

/** The state a run takes when its terminal exits: a clean exit finished the work, anything else failed it. */
export function terminalStateForExitCode(code: number): Extract<RunState, 'finished' | 'failed'> {
  return code === 0 ? 'finished' : 'failed'
}

/**
 * Write the terminal state for every in-flight run the exiting PTY held.
 *
 * The ledger otherwise has no way to end a run: `finishRun` is only ever reached from a recovery
 * that gave up, so a run whose agent exited stayed in flight for ever and every later boot reopened
 * it. This is the missing end of the lifecycle, driven by the one authority that knows the process
 * is gone.
 *
 * Boundaries, in order:
 * - A PTY no run recorded is ignored: most sessions are shells, and they are not runs at all.
 * - A run in `recovering` is left alone: its old PTY's exit can arrive after the recovery already
 *   claimed it, and closing it there would kill the run the recovery is bringing back.
 * - A run that is already terminal cannot match: `listOpenRuns` only returns in-flight runs, so a
 *   repeated exit for the same PTY finds nothing the second time and changes nothing.
 *
 * Returns the ids of the runs it closed. Reading the runs and writing their end happen in one
 * synchronous step, so two exits for the same PTY cannot both see the run as in flight.
 */
export function closeRunsForExitedPty(
  store: LedgerStore,
  exit: RunExitFacts,
  now: number = Date.now()
): string[] {
  if (exit.id === '') {
    return []
  }
  const closed: string[] = []
  for (const run of store.listOpenRuns()) {
    if (run.ptyId !== exit.id || run.state === 'recovering') {
      continue
    }
    const state = terminalStateForExitCode(exit.code)
    try {
      store.finishRun(run.id, state, now, {
        kind: state,
        payload: JSON.stringify({
          source: 'pty-exit',
          ptyId: exit.id,
          code: exit.code,
          incarnationId: exit.incarnationId,
          cause: exit.cause
        }),
        at: now
      })
      closed.push(run.id)
    } catch (error) {
      // One unwritable run must not stop the others from being closed.
      console.error(`[steward] could not close run ${run.id} after its terminal exited:`, error)
    }
  }
  return closed
}

/**
 * Close the ledger for one exit event. Never throws: this runs inside the provider's exit fan-out,
 * where a ledger failure must not affect the renderer's own exit handling.
 */
export function observeRunExit(exit: RunExitFacts): void {
  try {
    const ledger = getLedger()
    if (!ledger) {
      // No ledger this run: nothing was recorded, so nothing needs an end.
      return
    }
    const closed = closeRunsForExitedPty(ledger, exit)
    if (closed.length > 0) {
      console.info(
        `[steward] closed ${closed.length} run(s) as ${terminalStateForExitCode(exit.code)} after pty ${exit.id} exited with code ${exit.code}`
      )
    }
  } catch (error) {
    console.error('[steward] failed to close runs for an exited terminal:', error)
  }
}

/** Subscribe the ledger to a source of PTY exits; returns the unsubscribe. */
export function observeRunExits(source: RunExitSource | null | undefined): () => void {
  if (!source) {
    return () => {}
  }
  try {
    return source.onExit(observeRunExit)
  } catch (error) {
    console.error('[steward] could not subscribe to terminal exits:', error)
    return () => {}
  }
}

let started = false

/**
 * Start the process-wide observer against the local PTY provider.
 *
 * Imported lazily: the provider graph (daemon, Electron) has no business in a unit test of the
 * ledger, and boot must stay free of it. Failure is logged and swallowed — a host without a
 * provider still records launches; it just cannot close them at exit, which is no worse than the
 * behaviour before this observer existed.
 */
export async function startRunLifecycleObserver(): Promise<void> {
  if (started) {
    return
  }
  started = true
  try {
    const { localProvider } = await import('../ipc/pty/provider/registry')
    observeRunExits(localProvider)
  } catch (error) {
    started = false
    console.error(
      '[steward] terminal exit observer not started; runs will stay open after their agent exits:',
      error
    )
  }
}

/** Test-only: forget that the observer started, so a test can start it again. */
export function resetRunLifecycleObserverForTests(): void {
  started = false
}

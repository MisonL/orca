import type { RuntimePtyController } from './runtime-pty-controller-contract'
import { RUNTIME_PTY_EXIT_WAIT_MS } from './runtime-pty-controller-contract'
import { errorMessage } from '../../shared/error-message'

/**
 * What a host can answer when asked to end a PTY that no pane points at (M5 §4.9, D-M5-10). The three
 * verdicts are the answers the steward's stop channel already knows how to settle with: `killed` ends
 * the run, `live` leaves it to a person, `unverifiable` lets the exit that follows end it.
 */
export type RuntimePtyStopVerdict = 'killed' | 'live' | 'unverifiable'

/** How long a caller should give this: the same budget the runtime spends waiting for an exit record. */
export const PANELESS_STOP_WAIT_MS = RUNTIME_PTY_EXIT_WAIT_MS

/** The narrowest controller that can answer: a way to ask, and a way to read whether it took. */
export type PtyStopAsk = Pick<RuntimePtyController, 'kill' | 'stopAndWait' | 'probePtyLiveness'>

/**
 * Stop the PTY named without needing a pane to hold it, and say what that proved.
 *
 * `null` means the host could not be asked at all: no controller, a request it refused, or a failure
 * before the stop went out. Callers must read that as "nothing was stopped" and never as a verdict — a
 * run reported killed while its worker runs on is how a replacement starts beside it (C-M4-22).
 *
 * `deadlineMs` is an absolute epoch-ms bound on waiting for the exit, the unit `stopAndWait` takes.
 */
export async function stopPtyWithoutPane(
  controller: PtyStopAsk | null | undefined,
  ptyId: string,
  deadlineMs: number
): Promise<RuntimePtyStopVerdict | null> {
  if (controller === null || controller === undefined || ptyId === '') {
    return null
  }
  if (controller.stopAndWait !== undefined) {
    let proven = false
    try {
      proven = await controller.stopAndWait(ptyId, { deadlineMs })
    } catch (error) {
      // The helper turns provider failures into `false`, so a throw means either that the request never
      // went out or that the host failed while reporting it. Either way nothing is claimed about the
      // process, because a stop this module cannot account for must not end a run.
      console.warn(
        `[pty] could not ask for ${ptyId} to be stopped without a pane:`,
        errorMessage(error)
      )
      return null
    }
    return proven ? 'killed' : await livenessVerdictOf(controller, ptyId, deadlineMs)
  }
  let accepted = false
  try {
    accepted = controller.kill(ptyId)
  } catch (error) {
    console.warn(
      `[pty] could not ask for ${ptyId} to be killed without a pane:`,
      errorMessage(error)
    )
    return null
  }
  // `true` only says a provider took the request (it is answered before any shutdown settles), and
  // `false` only says this controller could not route it — neither is a fact about the process, so the
  // verdict still has to come from the read below.
  return accepted ? await livenessVerdictOf(controller, ptyId, deadlineMs) : null
}

/**
 * What the host can still say about the process once its own stop came back unproven, read before the
 * deadline this stop was given. The probe waits on the owning provider — on an older host that includes
 * the daemon's own startup — and `stopAndWait`'s deadline does not cover it, so the read that decides
 * this verdict is bounded here rather than left to answer whenever it can.
 */
async function livenessVerdictOf(
  controller: PtyStopAsk,
  ptyId: string,
  deadlineMs: number
): Promise<RuntimePtyStopVerdict> {
  const probe = controller.probePtyLiveness
  if (probe === undefined) {
    return 'unverifiable'
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  // The async IIFE catches a probe that throws before returning a promise (a synchronous implementation)
  // in the same catch as a rejected one: either way the host answered nothing about the process.
  const answered: Promise<RuntimePtyStopVerdict> = (async () =>
    livenessOf(await probe.call(controller, ptyId)))().catch(
    (): RuntimePtyStopVerdict => 'unverifiable'
  )
  const overdue = new Promise<RuntimePtyStopVerdict>((resolve) => {
    timer = setTimeout(() => resolve('unverifiable'), Math.max(1, deadlineMs - Date.now()))
  })
  try {
    return await Promise.race([answered, overdue])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

// `true` is the owning provider proving the PTY is still there, which is the one answer that must never
// be written as a stop. A bare absence is not folded into a kill: the daemon answers `null` for a size
// it has no session for, so "not listed" and "listed and ended" reach the same `false` here, and the
// cross-check that would tell them apart is skipped on the single-provider hosts this runs on. What is
// left unsaid is settled by the exit, which is what `unverifiable` is for.
function livenessOf(alive: boolean | null): RuntimePtyStopVerdict {
  return alive === true ? 'live' : 'unverifiable'
}

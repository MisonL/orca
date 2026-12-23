import type { RuntimePtyController } from './runtime-pty-controller-contract'
import { errorMessage } from '../../shared/error-message'

/**
 * What a host can answer when asked to end a PTY that no pane points at (M5 §4.9, D-M5-10). The three
 * verdicts are the answers the steward's stop channel already knows how to settle with: `killed` ends
 * the run, `live` leaves it to a person, `unverifiable` lets the exit that follows end it.
 */
export type RuntimePtyStopVerdict = 'killed' | 'live' | 'unverifiable'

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
      // The helper turns provider failures into `false`, so a throw here is the request never having
      // gone out — anything said about the process after it would be invented.
      console.warn(
        `[pty] could not ask for ${ptyId} to be stopped without a pane:`,
        errorMessage(error)
      )
      return null
    }
    return proven ? 'killed' : await verdictOfAbsence(controller, ptyId)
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
  // A synchronous kill only says the request was taken; a controller that has no such pty answers
  // false, and that is a host that cannot help, not a process that ended.
  return accepted ? await verdictOfAbsence(controller, ptyId) : null
}

/** What the host can still say about the process once its own stop came back unproven. */
async function verdictOfAbsence(
  controller: PtyStopAsk,
  ptyId: string
): Promise<RuntimePtyStopVerdict> {
  const probe = controller.probePtyLiveness
  if (probe === undefined) {
    return 'unverifiable'
  }
  let alive: boolean | null
  try {
    alive = await probe.call(controller, ptyId)
  } catch {
    return 'unverifiable'
  }
  // `false` is the owning provider proving the PTY absent — the same class of fact a proven stop rests
  // on — while `null` is it declining to say, which is never read as either ending.
  if (alive === false) {
    return 'killed'
  }
  return alive === true ? 'live' : 'unverifiable'
}

import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { SubmitOutcome } from './runner-context'

/**
 * The clock-driven half of the router (design §2.2, §2.4): a wake-up with no event behind it, so a
 * queued dispatch whose retry time arrived, and a deferral old enough to escalate, are noticed
 * without anything else happening. The id carries the epoch minute, so two ticks in one minute are
 * the same trigger and cannot be judged twice.
 */

/** One minute: the unit the tick id counts in, so a slower interval would still name minutes once. */
export const TICK_INTERVAL_MS = 60_000

export type TickInput = {
  /** The projects to wake, read fresh on every tick: a project added mid-run starts ticking at once. */
  projects: () => readonly { id: string }[]
  submit: (trigger: RouterTrigger) => Promise<SubmitOutcome>
  now: () => number
  intervalMs?: number
  /**
   * Whether the machine is fully awake (M4 §8.1 ruling): a tick judged inside a dark wake can carry
   * a due retry that starts a run, and a run started in a dark wake is frozen seconds later. False
   * skips the pass — the trigger id names the minute, so the next settled minute is a new wake-up
   * and nothing is judged twice. Absent means "assume settled".
   */
  settled?: () => boolean
}

/** Start the tick; the returned function stops it. */
export function startTick(input: TickInput): () => void {
  const handle = setInterval(() => {
    let now: number
    let projects: readonly { id: string }[]
    try {
      now = input.now()
      projects = input.projects()
      if (input.settled?.() === false) {
        // Inside a dark wake nothing is submitted at all: the minute's id is not consumed, and the
        // next settled minute owns its own id. The check is inside the guard so a throwing clock
        // lands in the same log-and-retry as a closed ledger.
        return
      }
    } catch (error) {
      // Reading the projects touches the ledger, which throws once it is closed. An exception
      // escaping an interval callback reaches the main-process guard, which turns it into an app
      // exit — one closed ledger must not take the whole app down, and the next minute is the retry.
      console.error('[steward] a tick pass could not start; the next one still runs:', error)
      return
    }
    const minute = Math.floor(now / TICK_INTERVAL_MS)
    for (const project of projects) {
      // The whole body is per-project guarded: building the trigger reads fields of a caller-owned
      // object, and reading them runs caller code. One unreadable project must not silence the rest.
      try {
        const trigger: RouterTrigger = {
          kind: 'tick',
          id: `tick:${project.id}:${String(minute)}`,
          projectId: project.id,
          now
        }
        // One rejected judgement must not stop the projects after it or the ticks that follow: the
        // next minute is the retry. The synchronous half is guarded for the same reason.
        void input.submit(trigger).catch((error: unknown) => {
          console.error(`[steward] tick submission failed for project ${project.id}:`, error)
        })
      } catch (error) {
        console.error(
          '[steward] one project could not be woken this minute; the rest still are:',
          error
        )
      }
    }
  }, input.intervalMs ?? TICK_INTERVAL_MS)
  // A pending tick must not hold the process (or a test run) open.
  handle.unref()
  return () => {
    clearInterval(handle)
  }
}

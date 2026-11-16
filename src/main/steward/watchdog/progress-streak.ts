import type { StewardRun } from '../ledger/types'

/**
 * A run that is alive but getting nowhere (M4 §6.1, C-M4-20): the plate moves — the agent keeps
 * running commands — but every one of them fails, so "silent" never fires and the run would burn its
 * whole attempt learning nothing.
 *
 * The facts are the `command` events `steward verify` records, each with its real exit code. The
 * watchdog is a streak, not a count: a worker that fails twice and then succeeds has progressed, and
 * its streak starts over. Only the tail of the run's own history is read.
 */

/** How many consecutive failing commands make a run "not progressing". */
export const PROGRESS_FAILURE_STREAK = 3

/** The trailing facts of a run's command stream, newest last, capped so a long run is not read whole. */
export const PROGRESS_SCAN_LIMIT = 64

/**
 * The length of the trail of non-zero exits at the end of the run's command events. A command whose
 * payload cannot be read is not counted either way: an unreadable exit code is an unknown, and an
 * unknown must never be the fact that gets a process killed.
 */
export function trailingFailureStreak(commands: readonly { payload: string }[]): number {
  let streak = 0
  for (const command of commands.toReversed()) {
    const exitCode = exitCodeOf(command.payload)
    if (exitCode === null) {
      return streak
    }
    if (exitCode === 0) {
      return streak
    }
    streak += 1
  }
  return streak
}

/** Whether this run's tail of commands is a streak long enough to be judged as no progress. */
export function notProgressing(
  commands: readonly { payload: string }[],
  threshold: number = PROGRESS_FAILURE_STREAK
): boolean {
  return trailingFailureStreak(commands) >= threshold
}

function exitCodeOf(payload: string): number | null {
  try {
    const exitCode = (JSON.parse(payload) as { exitCode?: unknown }).exitCode
    return typeof exitCode === 'number' && Number.isInteger(exitCode) ? exitCode : null
  } catch {
    return null
  }
}

/** The run's command events, oldest first, bounded to the newest `PROGRESS_SCAN_LIMIT` of them. */
export function recentCommands(events: readonly { kind: string; payload: string }[]): {
  payload: string
}[] {
  return events
    .filter((event) => event.kind === 'command')
    .slice(-PROGRESS_SCAN_LIMIT)
    .map((event) => ({ payload: event.payload }))
}

/** A run's own type alias, so the watchdog's signature does not need the ledger's. */
export type ProgressRun = Pick<StewardRun, 'id' | 'taskId'>

/**
 * What an upgrade does to a running steward (M4 design §6.3, acceptance item 12).
 *
 * The design's own table says what each shape can promise, and this module is only the mechanism
 * the daemon shape needs: orcad exits, a worker's PTY survives (the daemon keeps it), and the next
 * orcad boots, takes the lease and finds the run still open. Recovery then judges it by the daemon's
 * session inventory — the run is not interrupted at all.
 *
 * The window shape is different in kind: the desktop's router lives in the window's process, so an
 * upgrade takes the router and its PTYs together. The design's promise there is only that the next
 * launch *continues the work* via `--resume`, and that the run says so. That is what
 * `markInterruptedForUpgrade` records: a `note` project event per open run, written **before** the
 * process goes away, so after the upgrade a person can see "this ran through an upgrade" instead of
 * reading an unexplained gap.
 *
 * Neither function kills anything. The steward never stops a run to make an upgrade convenient.
 */
import { emitStewardChanged } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import type { StewardRun } from '../ledger/types'

export type UpgradeInterruptMode = 'daemon' | 'window'

export type UpgradeInterruptRecord = {
  mode: UpgradeInterruptMode
  /** Runs that were in flight when the upgrade began. */
  openRuns: number
  /** Cards written; a daemon upgrade writes none, because nothing was interrupted. */
  marked: number
}

/** What the next boot should say about each run that spanned an upgrade, for the view. */
export const UPGRADE_INTERRUPT_KEY_PREFIX = 'upgrade-interrupted:'

export function upgradeInterruptKey(runId: string, version: string): string {
  return `${UPGRADE_INTERRUPT_KEY_PREFIX}${runId}:${version}`
}

/**
 * Record, for the window shape, that the runs open right now are being interrupted by an upgrade of
 * `version`. Daemon shape is a no-op by design: its PTYs survive, so there is nothing to mark and
 * marking would make a continued run look interrupted.
 *
 * One card per `(run, version)`, so an upgrade retried after a failed install does not stack cards.
 */
export function markInterruptedForUpgrade(input: {
  store: LedgerStore
  mode: UpgradeInterruptMode
  version: string
  now?: number
}): UpgradeInterruptRecord {
  const runs: StewardRun[] = input.store.listOpenRuns()
  if (input.mode === 'daemon') {
    return { mode: 'daemon', openRuns: runs.length, marked: 0 }
  }
  let marked = 0
  for (const run of runs) {
    const projectId = projectOf(input.store, run)
    const wrote = input.store.appendProjectEventOnce({
      projectId,
      kind: 'interrupted',
      dedupeKey: upgradeInterruptKey(run.id, input.version),
      payload: JSON.stringify({
        detail: 'interrupted-by-upgrade',
        runId: run.id,
        version: input.version,
        resume: run.providerSessionId !== null
      }),
      runId: run.id,
      taskId: run.taskId,
      ...(input.now === undefined ? {} : { at: input.now })
    })
    if (wrote) {
      marked += 1
      // A window-mode upgrade that keeps running asks "resume?" in the ledger only; without this the
      // question reaches nobody until the next unrelated change.
      emitStewardChanged('decision', projectId)
    }
  }
  return { mode: 'window', openRuns: runs.length, marked }
}

/** The project a run belongs to, through its task; an orphan run names no project. */
function projectOf(store: LedgerStore, run: StewardRun): string {
  return (
    store.getRun(run.id)?.projectId ??
    store.listTasks().find((t) => t.id === run.taskId)?.projectId ??
    ''
  )
}

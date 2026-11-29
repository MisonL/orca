/**
 * The window shape's pre-quit step (M4 §6.3, acceptance item 12): record, before the process that
 * owns the router quits for an update, which runs the update is interrupting. It runs inside the
 * updater's `pre_quit_cleanup`, i.e. **before** the PTYs are killed, so the card cannot disappear with
 * the run it is about.
 *
 * Two decisions worth stating:
 *
 * - **Only the process that owns the router writes.** The desktop with orcad holding the lease has no
 *   repository of its own and must not touch orcad's ledger; it reports `skipped`. The process with a
 *   local ledger and a running router is the window shape, and that is the one that marks.
 * - **Never throws.** The hook sits in a chain whose failure aborts the install
 *   (`onBeforeUpdateQuitFailure: 'abort'` in the window). A steward bookkeeping failure must not be
 *   able to block a security update, so it logs and returns.
 */
import { getLedger } from '../ledger/ledger-singleton'
import { getRouterActions } from '../router/router-actions'
import { daemonOwnsFreshPersistentPtys } from '../../daemon/daemon-provider-state'
import { markInterruptedForUpgrade, type UpgradeInterruptRecord } from './update-interrupt'

export type UpdateInterruptHookResult =
  | { skipped: 'no-ledger' | 'no-router' }
  | UpgradeInterruptRecord

/**
 * Mark the runs an update will interrupt (the window shape) for `version`. `now`/`store`/the
 * provider probe are seams for tests; production passes none and reads the process-wide ledger,
 * clock and daemon state.
 *
 * The mode follows who owns the terminals, not which shell this is: the installer's `killAllPty`
 * ends only the in-process provider, so a router whose PTYs live in the daemon hands them over
 * before the window goes away and nothing is interrupted. A card there would say an upgrade broke
 * a run that in fact kept running.
 */
export function markStewardRunsForUpdateRestart(
  version: string,
  seams?: {
    store?: ReturnType<typeof getLedger>
    now?: number
    daemonOwnsPersistentPtys?: () => boolean
  }
): UpdateInterruptHookResult {
  try {
    const store = seams?.store ?? getLedger()
    if (store === null) {
      return { skipped: 'no-ledger' }
    }
    if (getRouterActions() === null) {
      // orcad owns the router: its PTYs survive the update, so nothing here is interrupted.
      return { skipped: 'no-router' }
    }
    const daemonOwns = seams?.daemonOwnsPersistentPtys ?? daemonOwnsFreshPersistentPtys
    const record = markInterruptedForUpgrade({
      store,
      mode: daemonOwns() ? 'daemon' : 'window',
      version,
      ...(seams?.now === undefined ? {} : { now: seams.now })
    })
    if (record.marked > 0) {
      console.warn(
        `[steward] update to ${version} interrupts ${String(record.marked)} run(s); each is marked and will resume with --resume`
      )
    }
    return record
  } catch (error) {
    console.error('[steward] could not record the update interruption:', error)
    return { skipped: 'no-ledger' }
  }
}

/** The version an update is installing, as the quit hook can see it; null when none is pending. */
export function updateVersionOf(status: { state: string; version?: string }): string | null {
  return status.version !== undefined && status.version !== '' ? status.version : null
}

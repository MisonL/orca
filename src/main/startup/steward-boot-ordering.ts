import SyncDatabase from '../sqlite/sync-database'
import type { StewardBudgetSettings } from '../../shared/steward-settings-types'
import { openStewardLedger, recoverStewardRuns, type StewardBootOptions } from '../steward/boot'
import type { StewardDispatchRuntime } from '../steward/dispatch/dispatch-task'
import type { RunUsageLookup } from '../steward/budget/run-cost-from-usage'
import { ledgerDatabasePathOf } from '../steward/ledger/serialized-writer'
import type { LedgerStore } from '../steward/ledger/store'
import { acquireStewardLease, type StewardLeaseOwner } from '../steward/lease/lease-owner'
import { startRouterRuntime } from '../steward/router/router-runtime'
import { startRunLifecycleObserver } from '../steward/run-lifecycle'

/**
 * Boot the steward ledger only once the daemon PTY provider can answer.
 *
 * Boot recovery judges every open run by one question — is this run's process still alive — and the
 * only authoritative answer is the daemon's session inventory. An inventory taken before the
 * provider is installed comes back incomplete, and `boot.ts` then declines every run rather than
 * guess. Declining is right when the inventory is genuinely unanswerable; asking too early is not.
 * It turns a cold daemon start — every launch after a reboot, and every launch right after a crash
 * that took the daemon down with it — into a boot that recovers nothing and marks nothing
 * `needs-human`, leaving the runs sitting in `running` on sessions that no longer exist.
 *
 * Fail-open on purpose: a provider that never becomes ready must not hold startup up. A rejection is
 * swallowed and the ledger boots anyway, where it reads the same incomplete inventory as before this
 * gate and keeps its conservative behaviour.
 *
 * The observer is subscribed before boot, not after: recovery spawns agents, and one of them can exit
 * while the rest of boot is still running. Subscribed afterwards, that exit lands in the gap — no
 * observer yet — and the run it belonged to stays open for ever, which is exactly the orphan boot is
 * trying to avoid. The subscription is also what makes an exit visible at all, so it goes first.
 */
export async function bootStewardLedgerAfterProviderReady(
  providerReady: Promise<unknown>,
  open: (options?: StewardBootOptions) => Promise<LedgerStore | null> = openStewardLedger,
  observe: () => Promise<void> = startRunLifecycleObserver
): Promise<LedgerStore | null> {
  await providerReady.catch(() => {})
  // Never fatal: a ledger without an exit observer records launches but cannot close them, which is
  // exactly the behaviour before the observer existed, and no reason to fail startup.
  try {
    await observe()
  } catch (error) {
    console.error('[steward] terminal exit observer failed to start:', error)
  }
  // Open only. Recovery waits for the lease (M4 §6.1 item 5, Ruling 3): a viewer must not spawn, and
  // only the owner may decide what liveness means.
  return open()
}

/**
 * The router's handle, kept at module level so the process has exactly one: a second start replaces
 * the first rather than stacking a second set of timers and a second exit subscriber on the ledger.
 */
let stopRouter: (() => void) | null = null

/**
 * The lease this process holds while it runs the router (§6.1): the token, the beat that renews it,
 * and the connection both live on. Kept beside the router because they have one lifetime — the
 * router may judge only for as long as the token is this process's.
 */
type RouterLease = { store: LedgerStore; owner: StewardLeaseOwner; connection: SyncDatabase }

let routerLease: RouterLease | null = null

/**
 * Boot the ledger and then start the router on top of it — under the ledger's own lease, because a
 * ledger may have only one router (§6.1). The daemon (`orca-steward.ts`) does the same; this is the
 * window-mode half, and without it an `orca serve --supervise` and an open window would both tick.
 *
 * A lease this process cannot take means another host owns the ledger: the desktop stays a viewer and
 * no router is wired, and — since the third round's Ruling 3 — **no recovery runs either**: the
 * viewer returned before `recoverStewardRuns`, so it cannot spawn a terminal or hand a run to a
 * person while the owner is judging the same run. The token is installed on the store as a fence, so
 * a write attempted after a takeover rolls back instead of landing beside the new owner's.
 *
 * The boot failure is the caller's, exactly as before: a ledger that could not open is a startup
 * problem, and the caller already has its try/catch for it. The router is not: it is a consumer of
 * the ledger, and a runtime that is not there yet (or a wiring that throws) must leave the app
 * running without it rather than fail startup for a judgement engine.
 *
 * There is no quit path: the process exiting releases the timers and the subscriptions, and the
 * ledger holds every claim, so the next launch re-wires the same sources. A lease left behind by a
 * process that exited is taken over once its heartbeat goes stale (§6.1's TTL).
 */
export async function bootStewardLedgerAndRouter(
  providerReady: Promise<unknown>,
  runtime: () => StewardDispatchRuntime | null,
  budgetSettings?: () => StewardBudgetSettings | null | undefined,
  runUsage?: RunUsageLookup
): Promise<void> {
  const store = await bootStewardLedgerAfterProviderReady(providerReady)
  try {
    const dispatchRuntime = runtime()
    if (store === null || dispatchRuntime === null) {
      return
    }
    stopStewardRouter()
    const lease = takeRouterLease(store)
    if (lease === 'held') {
      return
    }
    if (lease !== null) {
      routerLease = lease
      store.holdLeaseFence(lease.owner.fencing)
    }
    // Only now may this process recover (M4 §6.1 item 5, Ruling 3): it holds the ledger's lease, or
    // the ledger is private to it (in-memory). A viewer returned above and touches no run.
    await recoverStewardRuns(store)
    stopRouter = startRouterRuntime({
      store,
      runtime: dispatchRuntime,
      ...(budgetSettings === undefined ? {} : { budgetSettings }),
      ...(runUsage === undefined ? {} : { runUsage })
    }).dispose
  } catch (error) {
    console.error('[steward] router not started; startup continues without it:', error)
  }
}

/**
 * Take the router lease, or learn that another host has it.
 *
 * `'held'` is a mode, not a failure: the desktop keeps whatever it was already doing and simply does
 * not judge. `null` is "there is nothing to take" — an in-memory ledger is private to this process,
 * so there is no second host for a lease to exclude.
 */
function takeRouterLease(store: LedgerStore): RouterLease | 'held' | null {
  const path = ledgerDatabasePathOf(store)
  if (path === undefined) {
    return null
  }
  // Its own connection: the store's write funnel refuses a write issued while another is running,
  // and the heartbeat firing mid-decision on the store's connection would be exactly that.
  const connection = new SyncDatabase(path)
  connection.pragma('busy_timeout = 2000')
  try {
    const acquired = acquireStewardLease({
      db: connection,
      holder: `desktop-${String(process.pid)}`,
      pid: process.pid,
      onLost: (reason) => {
        console.warn(`[steward] desktop lost the router lease (${reason}); it will not judge again`)
        stopStewardRouter()
      }
    })
    if (acquired.kind === 'held') {
      console.warn(
        `[steward] desktop is a viewer: ${acquired.holder} holds the router lease (fencing ${String(acquired.fencing)})`
      )
      connection.close()
      return 'held'
    }
    return { store, owner: acquired.owner, connection }
  } catch (error) {
    connection.close()
    throw error
  }
}

/** Stop the router if one is running. Idempotent; the test seam and the explicit-stop path. */
export function stopStewardRouter(): void {
  const stop = stopRouter
  stopRouter = null
  stop?.()
  const lease = routerLease
  routerLease = null
  if (lease !== null) {
    // The fence comes off with the token: what this process writes after it stops judging (an exit
    // observation, a viewer's recovery claim) is not a decision beside the new owner's.
    lease.store.holdLeaseFence(null)
    lease.owner.stop()
    lease.connection.close()
  }
}

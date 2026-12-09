import SyncDatabase from '../sqlite/sync-database'
import type {
  StewardBudgetSettings,
  StewardImSettings,
  StewardLookAroundSettings
} from '../../shared/steward-settings-types'
import { openStewardLedger, recoverStewardRuns, type StewardBootOptions } from '../steward/boot'
import type { StewardDispatchRuntime } from '../steward/dispatch/dispatch-task'
import type { RunUsageLookup } from '../steward/budget/run-cost-from-usage'
import { emitStewardChanged } from '../steward/ledger/change-notifier'
import { ledgerDatabasePathOf } from '../steward/ledger/serialized-writer'
import type { LedgerStore } from '../steward/ledger/store'
import { acquireStewardLease, type StewardLeaseOwner } from '../steward/lease/lease-owner'
import { LEASE_RETRY_MS } from '../steward/lease/steward-lease'
import { getRouterActions } from '../steward/router/router-actions'
import { startRouterRuntime } from '../steward/router/router-runtime'
import { forwardImHandle, startStewardIm } from '../steward/triggers/im/im-boot'
import type { FolderPathLookup } from '../steward/router/project-directory'
import type { GithubPollHost } from '../steward/triggers/github-adapter'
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

/** The boot wiring a takeover reuses: the runtime thunk, §9's budget/usage readers, and folder paths. */
type RouterInputs = {
  runtime: () => StewardDispatchRuntime | null
  budgetSettings?: () => StewardBudgetSettings | null | undefined
  runUsage?: RunUsageLookup
  /**
   * How a `folder:<id>` workspace is placed (M4 §7). Read on every dispatch, like the runtime, so a
   * folder renamed, moved or removed between attempts is seen as it is then; null refuses that
   * dispatch rather than creating a workspace under a path made of the id.
   */
  folderPathOf?: FolderPathLookup
  /** The GitHub poll (M4 §5.2); absent means this host does not poll GitHub. */
  github?: GithubPollHost
  /** The IM block (M4 §5.3); absent means this host runs no platform connection. */
  im?: () => StewardImSettings | undefined
  /** The look block (M5 §4.4); absent means this host never looks around on its own. */
  lookAround?: () => StewardLookAroundSettings | null | undefined
}

/** What a viewer keeps so it can take the ledger over: the store and the wiring to judge with. */
type ViewerContext = { store: LedgerStore; inputs: RouterInputs }

/**
 * How often a viewer re-attempts the lease (§6.1, Ruling 2). Defined once at the lease layer so the
 * desktop and orcad retry on the same period; re-exported here for this host's tests and timers.
 */
export const TAKEOVER_RETRY_MS = LEASE_RETRY_MS

/** Present only while this process watches someone else's lease; cleared on takeover and by stop. */
let viewerTimer: { stop(): void } | null = null

/**
 * Bumped whenever this process stops owning the ledger (a loss, a stop, a superseding boot), so an
 * in-flight `becomeOwner` can see across the recovery await that the window closed underneath it.
 */
let ownershipEpoch = 0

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
 * A viewer does not stay passive (Ruling2, closed here): it re-attempts the lease on a timer and
 * takes the ledger over once the owner's beat goes stale or its process dies — otherwise a desktop
 * left open is unhosted for as long as the owner is down, the one gap a 7×24 promise cannot have.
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
  runUsage?: RunUsageLookup,
  folderPathOf?: FolderPathLookup,
  github?: GithubPollHost,
  im?: () => StewardImSettings | undefined,
  lookAround?: () => StewardLookAroundSettings | null | undefined
): Promise<void> {
  const store = await bootStewardLedgerAfterProviderReady(providerReady)
  // Any earlier boot's mode — judging, or watching with a retry timer — ends here: this call is the
  // process's latest word on the steward, and an orphaned watcher outliving a declined boot would
  // keep retrying against a decision already taken.
  stopStewardRouter()
  if (store === null) {
    return
  }
  const context: ViewerContext = {
    store,
    inputs: {
      runtime,
      ...(budgetSettings === undefined ? {} : { budgetSettings }),
      ...(runUsage === undefined ? {} : { runUsage }),
      ...(folderPathOf === undefined ? {} : { folderPathOf }),
      ...(github === undefined ? {} : { github }),
      ...(im === undefined ? {} : { im }),
      ...(lookAround === undefined ? {} : { lookAround })
    }
  }
  try {
    const dispatchRuntime = context.inputs.runtime()
    if (dispatchRuntime === null) {
      return
    }
    const lease = takeRouterLease(store, () => startViewerRetry(context))
    if (lease === 'held') {
      startViewerRetry(context)
      return
    }
    await becomeOwner(context, lease, dispatchRuntime)
  } catch (error) {
    console.error('[steward] router not started; startup continues without it:', error)
    // The lease may already be taken and fenced when the wiring failed: a heartbeat with no router
    // on it locks every other host out for ever. Release it and watch — a retry may win it back.
    stopStewardRouter()
    startViewerRetry(context)
  }
}

/**
 * Judge: fence the ledger with the token this process just won, recover what the previous owner left
 * open, then start the router. A viewer never reaches here — only its own ownership does. The
 * runtime is the one the caller proved before taking the lease: re-reading it here could answer null
 * *after* the beat is running, which would strand the lease with no router on it.
 *
 * Answers whether the router was started. Recovery is the one await inside an ownership: the lease
 * can be retaken during it, and the stop that takes it lifts the fence — resuming regardless would
 * start a judge whose writes sail through a null fence beside the new owner (§6.1's fencing exists
 * precisely to make that impossible).
 */
async function becomeOwner(
  context: ViewerContext,
  lease: RouterLease | null,
  dispatchRuntime: StewardDispatchRuntime
): Promise<boolean> {
  const { store, inputs } = context
  const epoch = ownershipEpoch
  if (lease !== null) {
    routerLease = lease
    store.holdLeaseFence(lease.owner.fencing)
  }
  // Only now may this process recover (M4 §6.1 item 5, Ruling 3): it holds the ledger's lease, or
  // the ledger is private to it (in-memory). A viewer returned above and touches no run.
  await recoverStewardRuns(store)
  if (epoch !== ownershipEpoch) {
    return false
  }
  const im = forwardImHandle()
  stopRouter = startRouterRuntime({
    store,
    runtime: dispatchRuntime,
    ...(inputs.budgetSettings === undefined ? {} : { budgetSettings: inputs.budgetSettings }),
    ...(inputs.runUsage === undefined ? {} : { runUsage: inputs.runUsage }),
    ...(inputs.folderPathOf === undefined ? {} : { folderPathOf: inputs.folderPathOf }),
    ...(inputs.github === undefined ? {} : { github: inputs.github }),
    ...(inputs.im === undefined ? {} : { im: im.host }),
    ...(inputs.lookAround === undefined ? {} : { lookAround: inputs.lookAround })
  }).dispose
  // IM starts after the router so an inbound message has a submit to reach. The forwarder lets the
  // router's dispose stop it; a lease lost during the start keeps the new handle closed.
  const imSettings = inputs.im
  const ledgerPath = ledgerDatabasePathOf(store)
  if (imSettings !== undefined && ledgerPath !== undefined) {
    im.attach(
      await startStewardIm({
        settings: imSettings,
        ledgerPath,
        store,
        submit: (trigger) => {
          const actions = getRouterActions()
          if (actions === null) {
            throw new Error('the IM trigger arrived before the router registered')
          }
          return actions.submit(trigger)
        }
      })
    )
    if (epoch !== ownershipEpoch) {
      await im.stop()
    }
  }
  return true
}

/** Re-attempt the lease on a period. An in-memory ledger has no owner to wait out: no retry starts. */
function startViewerRetry(context: ViewerContext): void {
  stopViewerRetry()
  if (ledgerDatabasePathOf(context.store) === undefined) {
    return
  }
  const timer = setInterval(() => {
    void attemptTakeover(context)
  }, TAKEOVER_RETRY_MS)
  // A viewer's timer must not be what keeps the process alive at shutdown.
  timer.unref?.()
  viewerTimer = { stop: () => clearInterval(timer) }
}

function stopViewerRetry(): void {
  const timer = viewerTimer
  viewerTimer = null
  timer?.stop()
}

/**
 * One retry: take the lease if the row now allows it, judge if this process won. A held answer costs
 * one CAS and waits for the next period; an unreadable ledger — or a state read that exploded —
 * waits with a line in the log, because the next period may answer and a timer callback must never
 * end in an unhandled rejection.
 */
async function attemptTakeover(context: ViewerContext): Promise<void> {
  const attempt = tryTakeLease(context)
  if (attempt.kind === 'wait') {
    return
  }
  if (attempt.kind === 'failed') {
    console.warn('[steward] desktop could not take the lease over this period:', attempt.error)
    return
  }
  stopViewerRetry()
  try {
    const judging = await becomeOwner(context, attempt.lease, attempt.runtime)
    if (!judging) {
      // The lease went away during recovery; the loss path already released it and re-armed the
      // watcher — nothing here may speak of a takeover that did not complete.
      return
    }
  } catch (error) {
    // A failed takeover has already taken the lease and fenced the store: release both, then keep the
    // ledger to its owner and try again. Without this, a router wiring throw leaves a heartbeat with
    // no ticking router and an unhandled rejection from the timer.
    console.error('[steward] takeover failed; releasing the lease and retrying:', error)
    stopStewardRouter()
    startViewerRetry(context)
    return
  }
  // The panes were reading a steward that was not judging; tell them the answer changed.
  emitStewardChanged('all')
  console.warn('[steward] desktop took the router lease over; it is judging now')
}

type LeaseAttempt =
  | { kind: 'judging'; lease: RouterLease; runtime: StewardDispatchRuntime }
  | { kind: 'wait' }
  | { kind: 'failed'; error: unknown }

/** The retry's synchronous half, inside one try: both the runtime read and the lease CAS may fail. */
function tryTakeLease(context: ViewerContext): LeaseAttempt {
  try {
    const runtime = context.inputs.runtime()
    // A runtime that is not there yet cannot judge; leave the ledger to its current owner.
    if (runtime === null) {
      return { kind: 'wait' }
    }
    const lease = takeRouterLease(context.store, () => startViewerRetry(context))
    if (lease === 'held') {
      return { kind: 'wait' }
    }
    if (lease === null) {
      // A retry only ever arms for a file-backed ledger; a private one has no path to answer null.
      return { kind: 'wait' }
    }
    return { kind: 'judging', lease, runtime }
  } catch (error) {
    return { kind: 'failed', error }
  }
}

/**
 * Take the router lease, or learn that another host has it.
 *
 * `'held'` is a mode, not a failure: the desktop keeps whatever it was already doing and simply does
 * not judge. `null` is "there is nothing to take" — an in-memory ledger is private to this process,
 * so there is no second host for a lease to exclude.
 *
 * `onLostTail` runs after this process stops its router on a loss. A viewer displaced again must go
 * back to watching, so the takeover path re-arms the retry here rather than stalling with none.
 */
function takeRouterLease(store: LedgerStore, onLostTail?: () => void): RouterLease | 'held' | null {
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
        onLostTail?.()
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

/** Stop the router and watching. Idempotent; the test seam and the explicit-stop path. */
export function stopStewardRouter(): void {
  // The bump must land on every path that ends an ownership (the abandonment tests pin omissions);
  // extra bumps elsewhere are unobservable, so no test pins this location itself — only gaps here.
  ownershipEpoch += 1
  stopViewerRetry()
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

/**
 * The steward host's lease life inside orcad (M4 §6.2 + §6.1 Ruling 2): own, watch, take over, lose,
 * hand back. Split from `orcad-steward.ts` so the entry point stays a boot sequence and this file is
 * the one state machine a reader has to hold at once.
 */
import SyncDatabase from '../sqlite/sync-database'
import { installStewardRemoteGateway } from '../runtime/rpc/steward-read-rpc'
import { recoverStewardRuns, type StewardBootOptions } from '../steward/boot'
import { ledgerDatabasePathOf } from '../steward/ledger/serialized-writer'
import type { LedgerStore } from '../steward/ledger/store'
import { acquireStewardLease, type StewardLeaseOwner } from '../steward/lease/lease-owner'
import { LEASE_RETRY_MS } from '../steward/lease/steward-lease'
import { createStewardRemoteGateway } from '../steward/remote/steward-remote-gateway'
import { clearRouterActions, getRouterActions } from '../steward/router/router-actions'
import type { RouterActions } from '../steward/router/router-actions'
import { startRouterRuntime, type StopRuntime } from '../steward/router/router-runtime'
import { forwardImHandle, startStewardIm } from '../steward/triggers/im/im-boot'
import type { FolderPathLookup } from '../steward/router/project-directory'
import type { StewardDispatchRuntime } from '../steward/dispatch/dispatch-task'
import { ghExecFileAsync } from '../git/runner'
import type { StewardSettings } from '../../shared/steward-settings-types'

export type StewardHostMode = 'owner' | 'viewer' | 'unavailable'

export type StewardHost = {
  /** Read live, not snapshotted: a host flips between owner and viewer as the lease moves. */
  readonly mode: StewardHostMode
  /** The lease token this host holds while it owns the router, read live like `mode`. */
  readonly fencing: number | null
  stop(): void
}

export type StewardOrcadHostInput = {
  /** The host's PTY runtime: exactly what the router needs to spawn and stop runs. */
  runtime: () => (StewardDispatchRuntime & StopRuntime) | null
  /** Waits for startup phases the daemon needs before it can create a terminal. */
  providerReady: Promise<unknown>
  ledgerPath?: string
  pid?: number
  /** The identity this host writes into the lease row, e.g. `orcad-<pid>`. */
  holder?: string
  now?: () => number
  /** Test seams: a caller that wants boot's recovery step or its own dispatch runtime. */
  boot?: Omit<StewardBootOptions, 'ledgerPath'>
  /**
   * The profile this host reads (M4 §9): the budget block is taken from it on every dispatch, so a
   * cap set in the window is enforced by the daemon too. Absent means no settings source; the router
   * then starts without the dollar gate.
   */
  settings?: { getSettings(): StewardSettings }
  /**
   * How a `folder:<id>` workspace is placed (M4 §7). The daemon reads the same profile the window
   * does, so a folder project one host could dispatch is not refused by the other; absent keeps the
   * conservative answer (refuse, with an error card, rather than invent a path).
   */
  folderPathOf?: FolderPathLookup
  /** Called after the lease is lost, so the host can log or schedule a restart. */
  onLeaseLost?: (reason: string) => void
  /**
   * Test seam: the open step. Throwing here is how a test simulates "the ledger could not be opened",
   * because open swallows its own failures by design and a real unreadable file needs a real crash
   * to produce. Recovery is no longer part of this step — it waits for the lease (Ruling 3).
   */
  bootLedger?: (ledgerPath: string) => Promise<void>
}

/**
 * The host's whole lease life over a ledger that opened. `store` is a parameter (never null) so no
 * path below has to re-check it; the caller owns the "no ledger this boot" answer.
 */
export async function hostOverLedger(
  store: LedgerStore,
  input: StewardOrcadHostInput
): Promise<StewardHost> {
  const holder = input.holder ?? `orcad-${String(input.pid ?? process.pid)}`
  const now = input.now ?? Date.now
  /** Live ownership state; both null while this host watches. `mode`/`fencing` read them. */
  let lease: StewardLeaseOwner | null = null
  let leaseConnection: SyncDatabase | null = null
  let router: { dispose(): void } | null = null
  let retryTimer: { stop(): void } | null = null
  let stopped = false
  /**
   * Bumped whenever an ownership ends here (loss, stop, abandoned takeover). A takeover in its
   * recovery await compares it on waking: the lease can be retaken underneath it, and wiring a
   * router after that would judge with a fence the loss already lifted (§6.1's fencing).
   */
  let ownershipEpoch = 0

  const publishViewerGateway = (): void => {
    publishGateway(store, null, null)
  }

  const stopRetry = (): void => {
    const timer = retryTimer
    retryTimer = null
    timer?.stop()
  }

  const armRetry = (): void => {
    stopRetry()
    const timer = setInterval(() => {
      void attemptTakeover()
    }, LEASE_RETRY_MS)
    // Watching must not be what keeps the daemon alive at shutdown.
    timer.unref?.()
    retryTimer = { stop: () => clearInterval(timer) }
  }

  /** Release the current ownership (if any): the writes it would make are refused by the row. */
  const releaseOwnership = (): void => {
    ownershipEpoch += 1
    try {
      router?.dispose()
    } catch (error) {
      console.error('[steward] orcad: router teardown on release failed:', error)
    }
    router = null
    clearRouterActions(getRouterActions() ?? undefined)
    const owned = lease
    const connection = leaseConnection
    lease = null
    leaseConnection = null
    if (owned !== null) {
      // The fence goes off with the token: the daemon still records launches and observations on
      // this store after it stops judging, and a stale token would roll every one of those writes
      // back for the rest of the process's life.
      store.holdLeaseFence(null)
      owned.stop()
    }
    connection?.close()
  }

  function handleLost(reason: string): void {
    console.warn(
      `[steward] orcad lost the router lease (${reason}); it will not write decisions again`
    )
    releaseOwnership()
    publishViewerGateway()
    if (!stopped) {
      armRetry()
    }
    input.onLeaseLost?.(reason)
  }

  /** Take the lease now, or learn who holds it. `'held'` costs one closed extra connection. */
  const tryAcquire = (): StewardLeaseOwner | 'held' => {
    const connection = openLeaseConnection(store)
    try {
      const acquired = acquireStewardLease({
        db: connection,
        holder,
        pid: input.pid ?? process.pid,
        now,
        onLost: (reason) => handleLost(reason)
      })
      if (acquired.kind === 'held') {
        connection.close()
        return 'held'
      }
      lease = acquired.owner
      leaseConnection = connection
      return acquired.owner
    } catch (error) {
      connection.close()
      throw error
    }
  }

  /**
   * Fence, recover, wire, publish — as an owner. Answers whether the router is judging: a false
   * means the token moved during recovery and `handleLost` has already unwound this ownership;
   * resuming regardless would start a judge beside the new owner.
   */
  async function becomeOwner(owner: StewardLeaseOwner): Promise<boolean> {
    const epoch = ownershipEpoch
    // Every write this host makes now has to prove it still holds the token (§6.1 item 3).
    store.holdLeaseFence(owner.fencing)
    // Only the owner recovers (Ruling 3); before the router, so boot reconciliation sees what
    // recovery already settled.
    await recoverStewardRuns(store, input.boot)
    if (epoch !== ownershipEpoch) {
      return false
    }
    const dispatchRuntime = input.runtime()
    if (dispatchRuntime === null) {
      throw new Error('the terminal runtime went away while the lease was being taken')
    }
    const im = forwardImHandle()
    router = startRouterRuntime({
      store,
      runtime: dispatchRuntime,
      im: im.host,
      ...(input.settings === undefined
        ? {}
        : {
            budgetSettings: () => input.settings?.getSettings().stewardBudget,
            // M4 §5.2: the daemon polls GitHub from the same profile block the window does — the
            // block, not a copy. It passes no PR-refresh budget here: that budget belongs to the
            // window's PR traffic, and the daemon has none of its own to share it with.
            github: {
              settings: () => input.settings?.getSettings().stewardGithub,
              runGh: (args: readonly string[]) => ghExecFileAsync([...args], { idempotent: true })
            },
            // M5 §4.4: the look block from the same profile block the window reads.
            lookAround: () => input.settings?.getSettings().stewardLookAround
          }),
      ...(input.folderPathOf === undefined ? {} : { folderPathOf: input.folderPathOf })
    })
    publishGateway(store, getRouterActions(), owner)
    // IM starts after the router, so an inbound message already has a submit to reach; the forwarder
    // lets the router's teardown stop it with the lease. A lost lease during the start keeps the new
    // handle closed instead of leaving a bot running beside a viewer.
    const ledgerPath = ledgerDatabasePathOf(store)
    const settings = input.settings
    if (ledgerPath !== undefined && settings !== undefined) {
      im.attach(
        await startStewardIm({
          settings: () => settings.getSettings().stewardIm,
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
      if (epoch !== ownershipEpoch || stopped) {
        await im.stop()
      }
    }
    return true
  }

  async function attemptTakeover(): Promise<void> {
    if (stopped || lease !== null) {
      return
    }
    let owner: StewardLeaseOwner | 'held'
    try {
      // A runtime that is not there yet cannot judge; leave the ledger to whoever holds it.
      if (input.runtime() === null) {
        return
      }
      owner = tryAcquire()
    } catch (error) {
      console.warn('[steward] orcad could not take the lease over this period:', error)
      return
    }
    if (owner === 'held') {
      return
    }
    stopRetry()
    try {
      const judging = await becomeOwner(owner)
      if (!judging) {
        return
      }
    } catch (error) {
      // The lease is taken and fenced by now: a wiring failure that keeps it would lock every
      // other host out behind a heartbeat with no router on it. Release, watch, retry.
      console.error('[steward] orcad: router wiring failed; releasing the lease:', error)
      releaseOwnership()
      publishViewerGateway()
      armRetry()
      return
    }
    console.warn('[steward] orcad took the router lease over; it is judging now')
  }

  // Boot: a runtime that does not exist yet means no lease is taken (the desktop's shape) — a
  // heartbeat with no router behind it would lock the ledger away from the other host for nothing.
  if (input.runtime() !== null) {
    let owner: StewardLeaseOwner | 'held'
    try {
      owner = tryAcquire()
    } catch (error) {
      console.error('[steward] orcad: lease could not be read; watching without a router:', error)
      owner = 'held'
    }
    if (owner !== 'held') {
      try {
        await becomeOwner(owner)
      } catch (error) {
        // Nothing was published yet, so the tail below is what makes this host a watching viewer.
        console.error('[steward] orcad: router wiring failed; answers will refuse:', error)
        releaseOwnership()
      }
    }
  }
  if (lease === null) {
    console.warn('[steward] orcad is a viewer; it will re-attempt the router lease')
    publishViewerGateway()
    armRetry()
  }

  return {
    get mode(): StewardHostMode {
      return lease !== null && router !== null ? 'owner' : 'viewer'
    },
    get fencing(): number | null {
      return lease?.fencing ?? null
    },
    stop(): void {
      if (stopped) {
        return
      }
      stopped = true
      stopRetry()
      releaseOwnership()
      installStewardRemoteGateway(null)
    }
  }
}

/**
 * The lease needs its own connection: the store's `runSerializedWrite` refuses a write issued while
 * another one is in progress, and a heartbeat firing mid-decision on the same connection would be
 * exactly that. A second WAL reader/writer observes the same rows and takes the write lock only for
 * the one-row UPDATE.
 */
function openLeaseConnection(store: LedgerStore): SyncDatabase {
  const path = ledgerDatabasePathOf(store)
  if (path === undefined) {
    throw new Error('steward lease needs the ledger path its store was opened on')
  }
  const db = new SyncDatabase(path)
  db.pragma('busy_timeout = 2000')
  return db
}

function publishGateway(
  store: LedgerStore | null,
  router: RouterActions | null,
  lease: StewardLeaseOwner | null
): void {
  if (store === null) {
    installStewardRemoteGateway(null)
    return
  }
  installStewardRemoteGateway(createStewardRemoteGateway({ store, router, lease }))
}

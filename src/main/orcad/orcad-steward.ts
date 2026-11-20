/**
 * The steward inside orcad (M4 design §6.2): open the ledger, take the router lease, recover the
 * runs only if this host owns it (Ruling 3), wire the router, and publish the six RPC answers.
 *
 * This is a function of the facts it is handed, not of `main-process-state`, so it can be driven by
 * orcad startup and by a test with a temporary ledger and a fake runtime. Every step degrades the
 * same way the desktop's startup does — the steward is an addition, never a prerequisite:
 *
 * | step                         | failure →                                          |
 * | ---------------------------- | -------------------------------------------------- |
 * | boot the ledger              | no ledger; nothing recorded, nothing answered      |
 * | acquire the lease            | viewer: still answers the four reads, writes refuse |
 * | wire the router              | viewer with a lease: `steward_router_unavailable`  |
 *
 * The lease is acquired **before** the router is wired and released **after** it is stopped, in the
 * tear-down: a successor that takes over during the stop would otherwise find a live heartbeat.
 */
import SyncDatabase from '../sqlite/sync-database'
import { installStewardRemoteGateway } from '../runtime/rpc/steward-read-rpc'
import { openStewardLedger, recoverStewardRuns, type StewardBootOptions } from '../steward/boot'
import { getLedger } from '../steward/ledger/ledger-singleton'
import { ledgerDatabasePathOf } from '../steward/ledger/serialized-writer'
import type { LedgerStore } from '../steward/ledger/store'
import { acquireStewardLease, type StewardLeaseOwner } from '../steward/lease/lease-owner'
import { readLease } from '../steward/lease/steward-lease'
import { createStewardRemoteGateway } from '../steward/remote/steward-remote-gateway'
import { clearRouterActions, getRouterActions } from '../steward/router/router-actions'
import type { RouterActions } from '../steward/router/router-actions'
import { startRouterRuntime, type StopRuntime } from '../steward/router/router-runtime'
import type { StewardDispatchRuntime } from '../steward/dispatch/dispatch-task'
import type { StewardSettings } from '../../shared/steward-settings-types'

export type StewardHostMode = 'owner' | 'viewer' | 'unavailable'

export type StewardHost = {
  mode: StewardHostMode
  /** The lease token this host holds, when it owns the router. */
  fencing: number | null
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
 * Boot, lease, wire, publish. Never throws: every failure is a mode (`viewer`/`unavailable`) and a
 * log line, because orcad must keep serving terminals whatever the steward does.
 */
export async function startStewardInOrcad(input: StewardOrcadHostInput): Promise<StewardHost> {
  await input.providerReady.catch(() => {})
  try {
    if (input.bootLedger !== undefined) {
      if (input.ledgerPath === undefined) {
        throw new Error('a test boot ledger needs a ledgerPath')
      }
      await input.bootLedger(input.ledgerPath)
    } else {
      await openStewardLedger({
        ...input.boot,
        ...(input.ledgerPath === undefined ? {} : { ledgerPath: input.ledgerPath })
      })
    }
  } catch (error) {
    console.error('[steward] orcad: ledger boot failed; the steward is unavailable here:', error)
    return { mode: 'unavailable', fencing: null, stop: () => {} }
  }
  const store = getLedger()
  if (store === null) {
    // Boot declined the ledger (a migration in flight, or one that has not drained): reads cannot be
    // answered from a file this process is not allowed to open, so the honest mode is unavailable.
    console.warn('[steward] orcad: no ledger this boot; steward RPC answers steward_unavailable')
    return { mode: 'unavailable', fencing: null, stop: () => {} }
  }

  const holder = input.holder ?? `orcad-${String(input.pid ?? process.pid)}`
  const now = input.now ?? Date.now
  const leaseConnection = openLeaseConnection(store)
  let router: { dispose(): void } | null = null
  const acquired = acquireStewardLease({
    db: leaseConnection,
    holder,
    pid: input.pid ?? process.pid,
    now,
    onLost: (reason) => {
      console.warn(
        `[steward] orcad lost the router lease (${reason}); it will not write decisions again`
      )
      // The lease is what let the router judge; the beat has stopped and the token is stale, so every
      // later write would roll back on the fence anyway. Stop the loop rather than let it retry into
      // refusals.
      router?.dispose()
      router = null
      input.onLeaseLost?.(reason)
    }
  })

  if (acquired.kind === 'held') {
    // The desktop (or another orcad) owns this ledger. This host still answers the four reads — the
    // whole point of §6.4 is that a viewer can see progress — but refuses both writes.
    console.warn(
      `[steward] orcad is a viewer: ${acquired.holder} holds the router lease (fencing ${String(acquired.fencing)})`
    )
    publishGateway(store, null, null)
    return { mode: 'viewer', fencing: null, stop: () => publishGateway(null, null, null) }
  }

  const lease: StewardLeaseOwner = acquired.owner
  // Every write this host makes now has to prove it still holds the token (§6.1 item 3): a takeover
  // that lands while a decision is being written turns that write into a rollback.
  store.holdLeaseFence(lease.fencing)
  // Only the owner recovers (M4 §6.1 item 5, Ruling 3): a viewer returned above and never spawns.
  // Recovery runs before the router so boot reconciliation sees what recovery already settled.
  await recoverStewardRuns(store, input.boot)
  const runtime = input.runtime()
  if (runtime === null) {
    console.warn('[steward] orcad owns the lease but has no terminal runtime; answers will refuse')
    publishGateway(store, null, lease)
    return {
      mode: 'viewer',
      fencing: lease.fencing,
      stop: () => {
        installStewardRemoteGateway(null)
        store.holdLeaseFence(null)
        lease.stop()
        leaseConnection.close()
      }
    }
  }

  try {
    router = startRouterRuntime({
      store,
      runtime,
      ...(input.settings === undefined
        ? {}
        : { budgetSettings: () => input.settings?.getSettings().stewardBudget })
    })
  } catch (error) {
    console.error('[steward] orcad: router wiring failed; answers will refuse:', error)
  }
  publishGateway(store, getRouterActions(), lease)

  let stopped = false
  return {
    mode: 'owner',
    fencing: lease.fencing,
    stop(): void {
      if (stopped) {
        return
      }
      stopped = true
      installStewardRemoteGateway(null)
      try {
        router?.dispose()
      } catch (error) {
        console.error('[steward] orcad: router teardown failed:', error)
      }
      clearRouterActions(getRouterActions() ?? undefined)
      // The lease is released last: the router is stopped before the heartbeat that proved ownership,
      // and the fence goes before the beat so no write is refused after this host stops judging.
      store.holdLeaseFence(null)
      lease.stop()
      leaseConnection.close()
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

/** The lease row as of now, for a host that wants to say who runs the steward (diagnostics). */
export function currentStewardLease(store: LedgerStore): ReturnType<typeof readLease> {
  const path = ledgerDatabasePathOf(store)
  if (path === undefined) {
    return null
  }
  const db = new SyncDatabase(path)
  try {
    return readLease(db)
  } finally {
    db.close()
  }
}

/**
 * Whether the steward is running work right now — the idle exit's "busy" probe, alongside an enabled
 * automation (M4 §6.2: orcad must not exit under a run it holds). A closed or unreadable ledger
 * answers false: the exit must not be blocked by a steward that cannot say.
 */
/**
 * Once per orcad startup: boot the ledger, take the lease, wire the router and publish the answers,
 * registering the stop as cleanup. A failure leaves the host running without a steward — orcad's
 * terminals never depend on it — and every failure path already logs its own reason.
 */
/**
 * The orcad host's one steward handle. orcad never stops orcad; the process exiting is what releases
 * the lease and the timers, exactly as the desktop's router boot is torn down by process exit.
 */
let orcadHost: StewardHost | null = null

export function stopStewardHostForOrcad(): void {
  const host = orcadHost
  orcadHost = null
  host?.stop()
}

export function startStewardHostForOrcad(
  runtime: () => StewardDispatchRuntime & StopRuntime,
  providerReady: Promise<unknown>,
  settings?: { getSettings(): StewardSettings }
): void {
  void startStewardInOrcad({
    runtime,
    providerReady,
    ...(settings === undefined ? {} : { settings }),
    onLeaseLost: (reason) => console.warn(`[steward] orcad router stopped judging: ${reason}`)
  }).then(
    (started) => {
      orcadHost = started
    },
    (error: unknown) => {
      console.error('[steward] orcad: steward startup failed; terminals continue:', error)
    }
  )
}

/**
 * Whether the steward is running work right now (M4 §6.2: a ledger with an open run is "busy", like an
 * enabled automation). A ledger that is closed or unreadable answers false: the idle exit must not be
 * blocked by a steward that cannot say.
 */
export function stewardHasOpenRuns(read: () => LedgerStore | null = getLedger): boolean {
  let store: LedgerStore | null
  try {
    store = read()
  } catch {
    return false
  }
  if (store === null) {
    return false
  }
  try {
    return store.listOpenRuns().length > 0
  } catch {
    return false
  }
}

/** The process-wide ledger, for a host that asks the steward a question after startup. */
export function stewardLedgerNow(): LedgerStore | null {
  return getLedger()
}

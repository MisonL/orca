/**
 * The router lease, owned by whoever boots the ledger (M4 design §6.1, C-M4-5).
 *
 * `StewardLeaseOwner` is the process-local half: it holds the ledger's own connection and the token
 * it was handed, and it is the only thing in this process allowed to say "the router may judge". The
 * heartbeat is a plain interval with a synchronous check, not a queued async job: the check is one
 * UPDATE on a synchronous SQLite connection, and a promise queue would let two beats straddle a
 * takeover.
 *
 * Loss is fatal to judging, not to the process: the caller is told through `onLost`, and every later
 * `holdsLease()`/`assertHoldsLease()` answers false. The router runtime stops on that signal; the
 * process itself keeps serving whatever else it was doing (window mode's desktop, orcad's terminals),
 * which is what "只读代理" means in practice.
 */
import type SyncDatabase from '../../sqlite/sync-database'
import {
  acquireLease,
  heartbeatLease,
  holdsLease,
  LEASE_HEARTBEAT_MS,
  LEASE_TTL_MS,
  readLease
} from './steward-lease'

export type LeaseLossReason = 'superseded' | 'ledger-unreadable'

export type QuarantinedHolder = { holder: string; pid: number; fencing: number }

export type StewardLeaseOwner = {
  readonly holder: string
  readonly fencing: number
  /** Whether this process still owns the lease. False after a takeover or a failed heartbeat. */
  holdsLease(): boolean
  /** Throw before writing when the lease is gone; the message names the holder that replaced us. */
  assertHoldsLease(): void
  /** The holder this process displaced, if it acquired by taking over a stale lease. */
  readonly quarantined: QuarantinedHolder | null
  stop(): void
}

export type AcquireResult =
  | { kind: 'acquired'; owner: StewardLeaseOwner }
  | { kind: 'held'; holder: string; heartbeatAt: number; fencing: number }

export type StewardLeaseHost = {
  db: SyncDatabase
  holder: string
  pid: number
  now?: () => number
  /** Runs synchronously on the losing edge of a heartbeat, before the next interval is decided. */
  onLost?: (reason: LeaseLossReason) => void
  /** Test seam; production uses `setInterval`. */
  schedule?: (tick: () => void, everyMs: number) => { stop(): void }
}

function defaultSchedule(tick: () => void, everyMs: number): { stop(): void } {
  const timer = setInterval(tick, everyMs)
  // A heartbeat must not be what keeps the process alive at shutdown.
  timer.unref?.()
  return { stop: () => clearInterval(timer) }
}

/** Try to become the router: one CAS on `steward_lease`, and on success a beating owner handle. */
export function acquireStewardLease(host: StewardLeaseHost): AcquireResult {
  const { db, holder, pid } = host
  const now = host.now ?? Date.now
  let current = readLease(db)
  let acquired = acquireLease(db, holder, pid, now(), now() - LEASE_TTL_MS, current?.fencing ?? 0)
  if (!acquired.acquired) {
    // §6.1 item 4: a fresh heartbeat from a process that no longer exists is a crash, not a live
    // holder — without this, a host that restarts inside the TTL finds its own predecessor's lease
    // and has to stay a viewer until the heartbeat ages out (or forever, if it does not retry).
    // The pid is only a hint: a reused pid makes this wait out the TTL, which is the safe side, and
    // the takeover still carries the token it read, so a third process racing in between is refused.
    const held = readLease(db)
    if (held !== null && held.pid !== pid && !processIsAlive(held.pid)) {
      current = held
      acquired = acquireLease(db, holder, pid, now(), now(), held.fencing)
    }
  }
  if (!acquired.acquired) {
    return {
      kind: 'held',
      holder: acquired.holder,
      heartbeatAt: acquired.heartbeatAt,
      fencing: acquired.fencing
    }
  }
  const quarantined =
    current !== null && current.holder !== holder
      ? { holder: current.holder, pid: current.pid, fencing: current.fencing }
      : null
  return { kind: 'acquired', owner: startOwner(host, acquired.fencing, quarantined) }
}

/**
 * Whether the pid names a process that exists. `EPERM` means it exists and belongs to someone else;
 * anything but `ESRCH` answers "alive", because a wrong "dead" answer takes a lease from a host that
 * is still working.
 */
function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: unknown }).code !== 'ESRCH'
  }
}

function startOwner(
  host: StewardLeaseHost,
  fencing: number,
  quarantined: QuarantinedHolder | null
): StewardLeaseOwner {
  const now = host.now ?? Date.now
  const schedule = host.schedule ?? defaultSchedule
  let lost: LeaseLossReason | null = null

  const lose = (reason: LeaseLossReason): void => {
    if (lost !== null) {
      return
    }
    lost = reason
    timer.stop()
    try {
      host.onLost?.(reason)
    } catch (error) {
      // The callback is the caller's; a throw must not turn the loss into an uncaught interval error.
      console.error('[steward] lease-loss handler failed:', error)
    }
  }

  const beat = (): void => {
    if (lost !== null) {
      return
    }
    try {
      // 'busy' is the write lock being held by a legitimate writer for a moment; only `false` is a
      // takeover. Anything thrown means the ledger is no longer answerable from here, and a router
      // that cannot prove its token must not judge.
      if (heartbeatLease(host.db, host.holder, fencing, now()) === false) {
        lose('superseded')
      }
    } catch {
      lose('ledger-unreadable')
    }
  }

  const timer = schedule(beat, LEASE_HEARTBEAT_MS)

  return {
    holder: host.holder,
    fencing,
    quarantined,
    holdsLease: (): boolean => lost === null && safeHolds(host.db, fencing),
    assertHoldsLease(): void {
      if (!this.holdsLease()) {
        throw new Error(
          `steward lease ${String(fencing)} is no longer held by ${host.holder}; the router must stop writing`
        )
      }
    },
    stop: (): void => {
      timer.stop()
    }
  }
}

function safeHolds(db: SyncDatabase, fencing: number): boolean {
  try {
    return holdsLease(db, fencing)
  } catch {
    return false
  }
}

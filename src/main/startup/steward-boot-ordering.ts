import { bootStewardLedger } from '../steward/boot'
import type { StewardDispatchRuntime } from '../steward/dispatch/dispatch-task'
import { getLedger } from '../steward/ledger/ledger-singleton'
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
  boot: () => Promise<void> = bootStewardLedger,
  observe: () => Promise<void> = startRunLifecycleObserver
): Promise<void> {
  await providerReady.catch(() => {})
  // Never fatal: a ledger without an exit observer records launches but cannot close them, which is
  // exactly the behaviour before the observer existed, and no reason to fail startup.
  try {
    await observe()
  } catch (error) {
    console.error('[steward] terminal exit observer failed to start:', error)
  }
  await boot()
}

/**
 * The router's handle, kept at module level so the process has exactly one: a second start replaces
 * the first rather than stacking a second set of timers and a second exit subscriber on the ledger.
 */
let stopRouter: (() => void) | null = null

/**
 * Boot the ledger and then start the router on top of it.
 *
 * The boot failure is the caller's, exactly as before: a ledger that could not open is a startup
 * problem, and the caller already has its try/catch for it. The router is not: it is a consumer of
 * the ledger, and a runtime that is not there yet (or a wiring that throws) must leave the app
 * running without it rather than fail startup for a judgement engine.
 *
 * There is no quit path: the process exiting releases the timers and the subscriptions, and the
 * ledger holds every claim, so the next launch re-wires the same sources.
 */
export async function bootStewardLedgerAndRouter(
  providerReady: Promise<unknown>,
  runtime: () => StewardDispatchRuntime | null
): Promise<void> {
  await bootStewardLedgerAfterProviderReady(providerReady)
  try {
    const store = getLedger()
    const dispatchRuntime = runtime()
    if (store === null || dispatchRuntime === null) {
      return
    }
    stopStewardRouter()
    stopRouter = startRouterRuntime({ store, runtime: dispatchRuntime }).dispose
  } catch (error) {
    console.error('[steward] router not started; startup continues without it:', error)
  }
}

/** Stop the router if one is running. Idempotent; the test seam and the explicit-stop path. */
export function stopStewardRouter(): void {
  const stop = stopRouter
  stopRouter = null
  stop?.()
}

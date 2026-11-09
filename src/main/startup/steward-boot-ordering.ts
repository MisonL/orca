import { bootStewardLedger } from '../steward/boot'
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

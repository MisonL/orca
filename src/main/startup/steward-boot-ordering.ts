import { bootStewardLedger } from '../steward/boot'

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
 */
export async function bootStewardLedgerAfterProviderReady(
  providerReady: Promise<unknown>,
  boot: () => Promise<void> = bootStewardLedger
): Promise<void> {
  await providerReady.catch(() => {})
  await boot()
}

import { lstatSync, unlinkSync } from 'node:fs'
import {
  endpointIsProvenDead,
  probeSocketConnect,
  type SocketProbeOutcome
} from './daemon-endpoint-probe'
import type { DaemonSocketIdentity } from './daemon-endpoint-ownership'

/**
 * Take back an endpoint a daemon start timed out on, when the endpoint is proven dead.
 *
 * Measured on the macOS test machine (2026-12-14): an unclean daemon exit left `daemon-v55.sock`
 * behind, the next start failed with "Daemon startup timed out", and the app fell back to local
 * PTYs until the file was removed by hand. The daemon's own publish path replaces a proven-dead
 * entry, but it never ran here — so the launcher is the last place that can notice.
 *
 * The proof and the removal follow the ownership rules already used for publishing: the probe must
 * answer `refused`/`missing` (a connected or inconclusive endpoint is never touched), and the
 * directory entry the probe judged must still be the same entry (dev+ino) before it is unlinked, so
 * a racing daemon's fresh socket is never deleted. Returns whether a file was actually removed.
 */
export async function reclaimProvenDeadEndpoint(
  socketPath: string,
  probe: (path: string) => Promise<SocketProbeOutcome> = probeSocketConnect
): Promise<boolean> {
  if (process.platform === 'win32') {
    // Named pipes vanish with their process and cannot be unlinked; there is nothing to reclaim.
    return false
  }
  const before = entryIdentityOf(socketPath)
  let outcome: SocketProbeOutcome
  try {
    outcome = await probe(socketPath)
  } catch {
    return false
  }
  if (!endpointIsProvenDead(outcome)) {
    return false
  }
  if (!sameIdentity(before, entryIdentityOf(socketPath))) {
    // The name changed while the probe ran; its death proof no longer describes this file.
    return false
  }
  try {
    unlinkSync(socketPath)
    return true
  } catch {
    // Absent already, or not ours to remove: the retry can still proceed from a clean state.
    return false
  }
}

/** lstat preserves dangling symlink identity, the same way the ownership module reads entries. */
function entryIdentityOf(socketPath: string): DaemonSocketIdentity | null {
  try {
    const stats = lstatSync(socketPath, { bigint: true })
    return { dev: stats.dev, ino: stats.ino }
  } catch {
    return null
  }
}

function sameIdentity(a: DaemonSocketIdentity | null, b: DaemonSocketIdentity | null): boolean {
  if (a === null || b === null) {
    return a === b
  }
  return a.dev === b.dev && a.ino === b.ino
}

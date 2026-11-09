import { getAllDaemonAdapters } from '../../daemon/daemon-provider-routing'
import { getDaemonProvider } from '../../daemon/daemon-provider-state'
import { isHoldingForNewerProtocolDaemon } from '../../daemon/daemon-newer-protocol-hold'
import { getDaemonRuntimeDir } from '../../daemon/daemon-launch-paths'
import { legacyDaemonProcessMayBeAlive } from '../../daemon/daemon-legacy-process-liveness'
import { PREVIOUS_DAEMON_PROTOCOL_VERSIONS } from '../../daemon/daemon-protocol-version'

/**
 * The daemon sessions that exist right now, and whether that answer is trustworthy.
 *
 * `complete === false` means at least one generation could not be listed (or a newer daemon is
 * being held), so a session missing from `ids` may still be alive. Callers must treat an incomplete
 * inventory as "unknown", never as "nothing is running": guessing would start a second process on a
 * session that is still live.
 */
export type LivePtyIds = { ids: ReadonlySet<string>; complete: boolean }

/**
 * Ask every daemon generation for its live sessions. The daemon outlives this process, so its
 * listing is the only authoritative answer to "is this run's process still there?".
 *
 * Mirrors `pty-management`'s session listing (same providers, same hold check) but returns a
 * completeness verdict instead of a bare array, because recovery has to tell the two apart.
 */
export async function listLivePtyIds(): Promise<LivePtyIds> {
  const provider = getDaemonProvider()
  if (!provider) {
    // No provider means no authority to ask, which is not the same as "no sessions".
    return { ids: new Set(), complete: false }
  }
  const adapters = getAllDaemonAdapters(provider)
  const results = await Promise.allSettled(adapters.map(async (adapter) => adapter.listSessions()))
  const ids = new Set<string>()
  for (const result of results) {
    if (result.status !== 'fulfilled') {
      continue
    }
    for (const session of result.value) {
      ids.add(session.sessionId)
    }
  }
  // With no adapter (failed startup), a failed listing, or a held newer daemon, unlisted sessions
  // can survive; only a full, answered inventory may be read as "these are all of them".
  const complete =
    adapters.length > 0 &&
    results.every((result) => result.status === 'fulfilled') &&
    !isHoldingForNewerProtocolDaemon() &&
    !legacyGenerationMayBeAlive(new Set(adapters.map((adapter) => adapter.protocolVersion)))
  return { ids, complete }
}

/**
 * Whether an older daemon generation Orca holds no adapter for may still be running sessions.
 *
 * A generation whose socket failed to come up never becomes an adapter, so its sessions cannot be
 * listed — and a run in one of them would look absent from the inventory. This mirrors the check the
 * daemon-side helper makes (`mayAnyDaemonRunSession`): a pid file naming a live process means that
 * generation may still own sessions, and silence is never absence. A runtime directory that cannot
 * even be named is the same answer.
 */
function legacyGenerationMayBeAlive(asked: ReadonlySet<number>): boolean {
  let runtimeDir: string
  try {
    runtimeDir = getDaemonRuntimeDir()
  } catch {
    return true
  }
  return PREVIOUS_DAEMON_PROTOCOL_VERSIONS.some(
    (version) => !asked.has(version) && legacyDaemonProcessMayBeAlive(runtimeDir, version)
  )
}

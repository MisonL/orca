/**
 * The cross-environment change feed (M4 §6.4): the other instance says when its ledger changed, and
 * the pane re-reads on that event instead of on a clock.
 *
 * A host built before the feed existed answers an error frame, and a build without the runtime
 * transport throws before any frame: both mean the same thing to the caller — poll instead. The
 * helper reports that through `onUnavailable` and never throws, so the caller has one code path
 * whether or not the feed is there.
 */
import { subscribeRuntimeRpc } from '@/runtime/runtime-rpc-subscribe'

export type RemoteChangeFeed = {
  /** Something changed on the host: read again. */
  onChange: () => void
  /** The feed is not available here (old host, no transport, closed stream): fall back to polling. */
  onUnavailable: () => void
}

/** Subscribe; resolves to the unsubscribe — a no-op when the feed is unavailable. */
export async function subscribeStewardChanges(
  environmentId: string,
  feed: RemoteChangeFeed
): Promise<() => void> {
  try {
    const handle = await subscribeRuntimeRpc(
      { kind: 'environment', environmentId },
      'steward.subscribeChanges',
      null,
      {
        onEvent: () => feed.onChange(),
        // An error frame or a transport close ends the feed; the caller goes back to the clock
        // rather than freezing on what it last read.
        onError: () => feed.onUnavailable(),
        onClose: () => feed.onUnavailable()
      }
    )
    return () => handle.unsubscribe()
  } catch {
    feed.onUnavailable()
    return () => undefined
  }
}

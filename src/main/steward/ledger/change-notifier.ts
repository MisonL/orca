/**
 * The ledger changed and the UI should re-read it. `run` and `project` name the part that changed,
 * `decision` says the router wrote a judgement, and `all` is for a change that spans them and is not
 * tied to one project.
 */
export type StewardChangeScope = 'run' | 'project' | 'decision' | 'all'

export type StewardChangeNotifier = (scope: StewardChangeScope, projectId?: string) => void

/** In-process subscribers: the router lives in the same process as the ledger and reads it again. */
export type StewardChangeListener = StewardChangeNotifier

/**
 * The process-wide subscriber, injected by the main-process wiring layer (which owns the renderer
 * send). This module deliberately knows nothing about Electron: the ledger runs behind the CLI and
 * in unit tests, where there is nobody to notify and no window to reach.
 */
let notifier: StewardChangeNotifier | null = null

/**
 * The in-process listeners, separate from `notifier` on purpose. `notifier` is last-install-wins
 * because there is exactly one window to push to; the router is a second consumer of the same events
 * and must not be dislodged by a window registering (or clearing) its push target.
 */
const listeners = new Set<StewardChangeListener>()

/** Install (or clear) the subscriber. The last one installed wins; nothing stacks. */
export function setStewardChangeNotifier(fn: StewardChangeNotifier | null): void {
  notifier = fn
}

/** Subscribe in-process; returns the unsubscribe. Independent of `setStewardChangeNotifier`. */
export function addStewardChangeListener(fn: StewardChangeListener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Remove a listener, by identity. The unsubscribe `addStewardChangeListener` returned does the same. */
export function removeStewardChangeListener(fn: StewardChangeListener): void {
  listeners.delete(fn)
}

/**
 * Tell the subscriber and the listeners what changed. Never throws: this is called after a ledger
 * write has already committed, so a notification problem must not turn that write into a failure.
 * Each subscriber is reached independently — one failing does not silence the others, and a failure
 * stays subscribed for the next change.
 */
export function emitStewardChanged(scope: StewardChangeScope, projectId?: string): void {
  const current = notifier
  if (current) {
    try {
      current(scope, projectId)
    } catch (error) {
      console.error('[steward] ledger change could not be pushed to the UI:', error)
    }
  }
  // Snapshot first: a listener may unsubscribe while being notified, and a write must not be failed
  // by it; a live iterator would also pick up a listener added mid-notification.
  for (const listener of Array.from(listeners)) {
    try {
      listener(scope, projectId)
    } catch (error) {
      console.error('[steward] ledger change could not be pushed to a listener:', error)
    }
  }
}

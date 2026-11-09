// Main-owned layout discovers surviving terminals whenever the local provider is installed or replaced.

type ReboundListener = () => void

const listeners = new Set<ReboundListener>()

export function onLocalPtyProviderRebound(listener: ReboundListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyLocalPtyProviderRebound(): void {
  notify(listeners)
}

const replacedListeners = new Set<ReboundListener>()

/**
 * Told every time the local provider *object* is swapped (daemon install, daemon restart, degraded
 * provider), in every build.
 *
 * Why a second event next to the rebound above: that one is only raised from
 * `rebindLocalProviderListeners`, which is gated on `ORCA_LAYOUT_OWNER_IS_MAIN` — a dark switch that
 * is off in shipped builds. A consumer whose subscription lives on the provider object itself (the
 * steward's terminal-exit observer) must re-subscribe in shipped builds too, so it needs a signal
 * that fires unconditionally at the one place the swap happens: `setLocalPtyProvider`.
 */
export function onLocalPtyProviderReplaced(listener: ReboundListener): () => void {
  replacedListeners.add(listener)
  return () => {
    replacedListeners.delete(listener)
  }
}

export function notifyLocalPtyProviderReplaced(): void {
  notify(replacedListeners)
}

function notify(target: ReadonlySet<ReboundListener>): void {
  for (const listener of target) {
    // One listener's failure never stops the rest or the rebind that called it.
    try {
      listener()
    } catch (error) {
      console.warn('[pty] provider rebound listener failed:', error)
    }
  }
}

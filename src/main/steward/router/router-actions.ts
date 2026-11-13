import type { RouterRunner } from './runner'

/**
 * The router the IPC layer answers through (R11-6). The runtime owns the one runner it wires —
 * `startRouterRuntime` registers it here after a successful start and clears it on dispose — so no
 * second runner is ever built for a message or an answer, and a boot that failed leaves this empty
 * rather than a half-wired handle.
 *
 * The handle is the runner's two entry points and nothing else: `submit` is where a person's message
 * is judged, and `handleHumanAction` is the only consumer of the seven card answers (design §2.4).
 */
export type RouterActions = Pick<RouterRunner, 'submit' | 'handleHumanAction'>

let current: RouterActions | null = null

export function setRouterActions(actions: RouterActions): void {
  current = actions
}

export function getRouterActions(): RouterActions | null {
  return current
}

/**
 * Clear the handle. Given the handle to clear, only that one is cleared: a runtime's dispose must
 * never unregister the router that booted after it. Called with nothing, it clears unconditionally.
 */
export function clearRouterActions(actions?: RouterActions): void {
  if (actions === undefined || current === actions) {
    current = null
  }
}

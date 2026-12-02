import type { HumanAction } from '../../../shared/steward-m3-types'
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

/**
 * The sending half of the IM runtime (M4 §5.3 7H). The host starts ingress itself — it owns the
 * settings and credentials — so the router only needs the two entries a person's action can reach:
 * a committed human answer, and a schedule coming due.
 */
export type ImWriteBackHost = {
  writeBackAnswer(input: {
    decisionId: number
    action: HumanAction
    projectId: string
  }): Promise<void>
  notifyScheduleFired(input: {
    projectId: string
    externalId: string
    text: string
    at: number
  }): Promise<void>
  /** Optional: the host may let the router's teardown close platform connections with it. */
  stop?(): Promise<void>
}

/**
 * Stop the IM runtime with the router. Never fatal: a platform close that fails leaves a log line,
 * and the process is already leaving this ownership.
 */
export function stopImHost(im: ImWriteBackHost | undefined): void {
  if (im?.stop === undefined) {
    return
  }
  void Promise.resolve()
    .then(() => im.stop?.())
    .catch((error: unknown) => {
      console.error('[steward] IM runtime stop failed:', error)
    })
}

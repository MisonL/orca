/**
 * The ledger changed and the UI should re-read it. `run` and `project` name the part that changed;
 * `all` is for a change that spans both and is not tied to one project.
 */
export type StewardChangeScope = 'run' | 'project' | 'all'

export type StewardChangeNotifier = (scope: StewardChangeScope, projectId?: string) => void

/**
 * The process-wide subscriber, injected by the main-process wiring layer (which owns the renderer
 * send). This module deliberately knows nothing about Electron: the ledger runs behind the CLI and
 * in unit tests, where there is nobody to notify and no window to reach.
 */
let notifier: StewardChangeNotifier | null = null

/** Install (or clear) the subscriber. The last one installed wins; nothing stacks. */
export function setStewardChangeNotifier(fn: StewardChangeNotifier | null): void {
  notifier = fn
}

/**
 * Tell the subscriber what changed. Never throws: this is called after a ledger write has already
 * committed, so a notification problem must not turn that write into a failure. A failure is
 * logged once per emit and the subscription stays in place for the next change.
 */
export function emitStewardChanged(scope: StewardChangeScope, projectId?: string): void {
  const current = notifier
  if (!current) {
    return
  }
  try {
    current(scope, projectId)
  } catch (error) {
    console.error('[steward] ledger change could not be pushed to the UI:', error)
  }
}

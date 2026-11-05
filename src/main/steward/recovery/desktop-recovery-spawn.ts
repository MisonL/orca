import {
  buildShellCommandFromArgv,
  resolveStartupShell
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import { createDesktopTerminal } from '../../runtime/orca-runtime-create-terminal-desktop'
import { mainProcessState } from '../../startup/main-process-state'
import type { RecoverySpawn } from './apply-recovery'

/** How long recovery waits for the window's first load; past this the run waits for a person. */
export const RENDERER_LOAD_TIMEOUT_MS = 15_000

const NO_WINDOW_MESSAGE = 'No window is available to recover a terminal in'

/**
 * Whether this host can turn a recovery plan into a terminal at all. A headless serve host has no
 * window to own the tab, so it must not run the plan: a spawn that can never succeed would close
 * every open run as needs-human instead of leaving it for a boot that can.
 */
export function canCreateRecoveryTerminal(): boolean {
  const runtime = mainProcessState.runtime
  if (!runtime) {
    return false
  }
  try {
    runtime.getAuthoritativeWindow(NO_WINDOW_MESSAGE)
    return true
  } catch {
    return false
  }
}

/**
 * The real recovery spawn: one new Orca terminal in the run's recorded cwd, running the recorded
 * argv. It goes through the desktop create path the app itself uses, so the recovered process gets
 * the host's shell, environment stamping and pane bookkeeping — never a bare child of this process.
 *
 * Presented in the background: recovery continues work the user already started, and stealing focus
 * for a session they are not looking at is worse than leaving it in the tab strip.
 */
export function createDesktopRecoverySpawn(): RecoverySpawn {
  return async (argv, cwd, env, worktreeId) => {
    const runtime = mainProcessState.runtime
    if (!runtime) {
      // Nothing to create a terminal in. Returning null hands the run to a person instead of
      // inventing a process outside Orca's bookkeeping.
      console.warn(`[steward] no runtime available; not recovering ${cwd}`)
      return null
    }
    try {
      // The run's argv is the whole command line; quote it for this host's shell so the recorded
      // flags (including quoted prompts) arrive as the same arguments they were.
      const command = buildShellCommandFromArgv(argv, resolveStartupShell(process.platform))
      const options = { command, cwd, ...(Object.keys(env).length === 0 ? {} : { env }) }
      if (worktreeId) {
        // A run with a recorded workspace comes back inside it: the host spawns the terminal in
        // that worktree, no renderer round trip needed, and names the session it started.
        const created = await runtime.createTerminal(`id:${worktreeId}`, {
          ...options,
          // Recovery continues work the user already started: it must not steal the view.
          presentation: 'background'
        })
        return created.ptyId ?? ''
      }
      if (!(await waitForRenderer(runtime))) {
        console.warn(`[steward] no loaded window to recover ${cwd} in; leaving the run for a human`)
        return null
      }
      const created = await createDesktopTerminal(runtime, options, 'background')
      // The window-owned path answers with a handle; the session behind it is the liveness evidence.
      return runtime.handles.get(created.handle)?.ptyId ?? ''
    } catch (error) {
      // A create that was refused or timed out proves no process is running there.
      console.warn(`[steward] recovery spawn failed in ${cwd}:`, error)
      return null
    }
  }
}

type RecoveryRuntime = NonNullable<typeof mainProcessState.runtime>

/**
 * The desktop create path asks the renderer to open the tab, and a renderer that has not started
 * listening yet silently drops that request — the create would then time out and the run would be
 * handed to a person for no reason. Recovery runs during startup, right after the window is
 * created, so wait for the first load before asking. A host with no window at all (headless serve)
 * cannot use this path and is reported as not spawned.
 */
async function waitForRenderer(runtime: RecoveryRuntime): Promise<boolean> {
  let contents
  try {
    contents = runtime.getAuthoritativeWindow(NO_WINDOW_MESSAGE).webContents
  } catch {
    return false
  }
  if (!contents.isLoading()) {
    return true
  }
  return await new Promise<boolean>((resolve) => {
    const settle = (loaded: boolean): void => {
      clearTimeout(timer)
      contents.removeListener('did-finish-load', onLoad)
      resolve(loaded)
    }
    const onLoad = (): void => settle(true)
    const timer = setTimeout(() => settle(false), RENDERER_LOAD_TIMEOUT_MS)
    timer.unref?.()
    contents.once('did-finish-load', onLoad)
  })
}

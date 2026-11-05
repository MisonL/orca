import { beforeEach, describe, expect, it, vi } from 'vitest'

// Electron, the runtime and the desktop create path are all replaced: this unit test owns the
// adapter's contract (what it passes on, and what it reports back), not the app's terminal create.
const harness = vi.hoisted(() => ({
  runtime: {} as unknown,
  createDesktopTerminal: vi.fn()
}))

vi.mock('../../startup/main-process-state', () => ({
  mainProcessState: { runtime: null as unknown }
}))

vi.mock('../../runtime/orca-runtime-create-terminal-desktop', () => ({
  createDesktopTerminal: harness.createDesktopTerminal
}))

import { mainProcessState } from '../../startup/main-process-state'
import { canCreateRecoveryTerminal, createDesktopRecoverySpawn } from './desktop-recovery-spawn'

/** Install a stand-in runtime; the real type is the whole app runtime, which this test never builds. */
function installRuntime(runtime: unknown): void {
  mainProcessState.runtime = runtime as never
}

/** A window whose renderer has already loaded, or one that finishes loading when told to. */
function windowThatIs(loading: boolean) {
  const listeners = new Map<string, () => void>()
  return {
    webContents: {
      isLoading: () => loading,
      once: (event: string, listener: () => void) => listeners.set(event, listener),
      removeListener: (event: string) => listeners.delete(event)
    },
    finishLoading: () => listeners.get('did-finish-load')?.()
  }
}

beforeEach(() => {
  harness.createDesktopTerminal.mockReset()
  harness.createDesktopTerminal.mockResolvedValue({ handle: 'h', tabId: 'tab-1' })
  harness.runtime = { getAuthoritativeWindow: () => windowThatIs(false) }
  installRuntime(harness.runtime)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('createDesktopRecoverySpawn', () => {
  it('runs the recorded argv as one shell command in the run cwd', async () => {
    const spawn = createDesktopRecoverySpawn()
    await expect(
      spawn(['claude', '--append-system-prompt', 'a b', '--resume', 'sess-1'], '/repo/wt', {
        ANTHROPIC_MODEL: 'opus'
      })
    ).resolves.toBe(true)

    const [runtime, options, presentation] = harness.createDesktopTerminal.mock.calls[0]
    expect(runtime).toBe(harness.runtime)
    expect(options.cwd).toBe('/repo/wt')
    expect(options.env).toEqual({ ANTHROPIC_MODEL: 'opus' })
    expect(presentation).toBe('background')
    // Quoted for this host's shell: `a b` stays one argument and the resume pair arrives intact.
    expect(String(options.command)).toContain("'a b'")
    expect(String(options.command)).toContain("'--resume' 'sess-1'")
  })

  it('omits an env override entirely when the run recorded none', async () => {
    await createDesktopRecoverySpawn()(['claude'], '/repo/wt', {})
    expect(harness.createDesktopTerminal.mock.calls[0][1]).not.toHaveProperty('env')
  })

  it('waits for the window to finish loading before asking it to open the tab', async () => {
    const window = windowThatIs(true)
    harness.runtime = { getAuthoritativeWindow: () => window }
    installRuntime(harness.runtime)

    const spawned = createDesktopRecoverySpawn()(['claude'], '/repo/wt', {})
    // The request would be dropped on a renderer that is still loading, so nothing is sent yet.
    await Promise.resolve()
    expect(harness.createDesktopTerminal).not.toHaveBeenCalled()

    window.finishLoading()
    await expect(spawned).resolves.toBe(true)
    expect(harness.createDesktopTerminal).toHaveBeenCalledTimes(1)
  })

  it('reports a failed create instead of throwing', async () => {
    harness.createDesktopTerminal.mockRejectedValue(new Error('Terminal creation timed out'))
    await expect(createDesktopRecoverySpawn()(['claude'], '/repo/wt', {})).resolves.toBe(false)
  })

  it('refuses to spawn at all when there is no runtime', async () => {
    installRuntime(null)
    await expect(createDesktopRecoverySpawn()(['claude'], '/repo/wt', {})).resolves.toBe(false)
    expect(harness.createDesktopTerminal).not.toHaveBeenCalled()
  })

  it('refuses to spawn when the host has no window to create a terminal in', async () => {
    harness.runtime = {
      getAuthoritativeWindow: () => {
        throw new Error('No window')
      }
    }
    installRuntime(harness.runtime)
    await expect(createDesktopRecoverySpawn()(['claude'], '/repo/wt', {})).resolves.toBe(false)
    expect(harness.createDesktopTerminal).not.toHaveBeenCalled()
  })
})

describe('canCreateRecoveryTerminal', () => {
  it('is true while a window can own the recovered tab', () => {
    expect(canCreateRecoveryTerminal()).toBe(true)
  })

  it('is false on a host with no window and on a host with no runtime', () => {
    harness.runtime = {
      getAuthoritativeWindow: () => {
        throw new Error('No window')
      }
    }
    installRuntime(harness.runtime)
    expect(canCreateRecoveryTerminal()).toBe(false)
    installRuntime(null)
    expect(canCreateRecoveryTerminal()).toBe(false)
  })
})

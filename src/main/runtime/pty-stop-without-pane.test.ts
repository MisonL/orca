import { describe, expect, it, vi } from 'vitest'
import { stopPtyWithoutPane, type PtyStopAsk } from './pty-stop-without-pane'

/**
 * The verdicts a host can give when asked to stop a PTY that no pane points at (M5 §4.9). These are
 * the only answers the steward's stop channel folds into C-M4-22's admissions, so the test that
 * matters is not "did we call the host" but "what did we claim from what the host said".
 */
describe('stopPtyWithoutPane', () => {
  const DEADLINE = 1_800_000_000_000

  it('reports a proven stop as killed, without probing again', async () => {
    const probe = vi.fn(async () => null)
    const controller: PtyStopAsk = {
      kill: () => true,
      stopAndWait: async (ptyId, opts) => {
        expect(ptyId).toBe('pty-1')
        expect(opts?.deadlineMs).toBe(DEADLINE)
        return true
      },
      probePtyLiveness: probe
    }

    await expect(stopPtyWithoutPane(controller, 'pty-1', DEADLINE)).resolves.toBe('killed')
    // A proven stop is the whole answer; a second read could only contradict it with stale data.
    expect(probe).not.toHaveBeenCalled()
  })

  it('refuses to read a bare absence as a kill, since an id never listed answers the same way', async () => {
    const controller: PtyStopAsk = {
      kill: () => true,
      stopAndWait: async () => false,
      probePtyLiveness: async () => false
    }

    // The daemon reports no size for a session it has never seen, which is the same answer a dead one
    // gives on these hosts — so only the exit, never this read, is allowed to end the run.
    await expect(stopPtyWithoutPane(controller, 'pty-1', DEADLINE)).resolves.toBe('unverifiable')
  })

  it('says a pty the host proves alive is still live', async () => {
    const controller: PtyStopAsk = {
      kill: () => true,
      stopAndWait: async () => false,
      probePtyLiveness: async () => true
    }

    await expect(stopPtyWithoutPane(controller, 'pty-1', DEADLINE)).resolves.toBe('live')
  })

  it('reads a probe that throws as unverifiable, not as either ending', async () => {
    const controller: PtyStopAsk = {
      kill: () => true,
      stopAndWait: async () => false,
      probePtyLiveness: async () => {
        throw new Error('the owner is unreachable')
      }
    }

    await expect(stopPtyWithoutPane(controller, 'pty-1', DEADLINE)).resolves.toBe('unverifiable')
  })

  it('reads a probe that throws before it returns a promise as unverifiable too', async () => {
    const controller: PtyStopAsk = {
      kill: () => true,
      stopAndWait: async () => false,
      probePtyLiveness: () => {
        throw new Error('the owner is unreachable')
      }
    }

    // The throw happened before any stop was issued and says nothing about the process either way:
    // it is the same unverifiable answer as a rejected probe, never the refusal a caller reads as
    // "nothing was asked".
    await expect(stopPtyWithoutPane(controller, 'pty-1', DEADLINE)).resolves.toBe('unverifiable')
  })

  it('leaves an unknown verdict unverifiable rather than guessing either way', async () => {
    const unprobed: PtyStopAsk = {
      kill: () => true,
      stopAndWait: async () => false,
      probePtyLiveness: async () => null
    }
    const noProbe: PtyStopAsk = { kill: () => true, stopAndWait: async () => false }

    await expect(stopPtyWithoutPane(unprobed, 'pty-1', DEADLINE)).resolves.toBe('unverifiable')
    await expect(stopPtyWithoutPane(noProbe, 'pty-1', DEADLINE)).resolves.toBe('unverifiable')
  })

  it('falls back to a plain kill when the host cannot wait for proof, and still reads liveness', async () => {
    const killed = vi.fn(() => true)
    const gone: PtyStopAsk = { kill: killed, probePtyLiveness: async () => false }
    const running: PtyStopAsk = { kill: killed, probePtyLiveness: async () => true }

    await expect(stopPtyWithoutPane(gone, 'pty-1', DEADLINE)).resolves.toBe('unverifiable')
    await expect(stopPtyWithoutPane(running, 'pty-1', DEADLINE)).resolves.toBe('live')
    // A synchronous kill only takes the request, which is why neither answer came from it directly.
    expect(killed).toHaveBeenCalledTimes(2)
  })

  it('refuses to claim anything for a host with no pty controller at all', async () => {
    const kill = vi.fn(() => true)

    await expect(stopPtyWithoutPane(undefined, 'pty-1', DEADLINE)).resolves.toBeNull()
    await expect(stopPtyWithoutPane(null, 'pty-1', DEADLINE)).resolves.toBeNull()
    // A run that never recorded a process is not one this can name.
    await expect(stopPtyWithoutPane({ kill }, '', DEADLINE)).resolves.toBeNull()
    expect(kill).not.toHaveBeenCalled()
  })

  it('refuses, rather than reporting a kill, when the host would not take the request', async () => {
    const rejected: PtyStopAsk = { kill: () => false, probePtyLiveness: async () => false }
    await expect(stopPtyWithoutPane(rejected, 'pty-1', DEADLINE)).resolves.toBeNull()

    const thrown: PtyStopAsk = {
      kill: () => true,
      stopAndWait: async () => {
        throw new Error('the daemon is not reachable')
      },
      probePtyLiveness: async () => false
    }
    // The throw means the request never went out, so nothing here is allowed to read as stopped.
    await expect(stopPtyWithoutPane(thrown, 'pty-1', DEADLINE)).resolves.toBeNull()
  })

  it('gives up on a host that stops answering, at the deadline, rather than hanging the caller', async () => {
    // The liveness probe awaits the daemon's own startup, which is not bounded by `stopAndWait`'s
    // deadline on an older host: a pass that waits on it loses its minute, so the read is raced too.
    vi.useFakeTimers()
    try {
      const deadline = Date.now() + 5_000
      const silent: PtyStopAsk = {
        kill: () => true,
        stopAndWait: async () => false,
        probePtyLiveness: () => new Promise<boolean>(() => {})
      }
      const asked = stopPtyWithoutPane(silent, 'pty-1', deadline)
      await vi.advanceTimersByTimeAsync(4_000)
      await expect(Promise.race([asked, Promise.resolve('pending')])).resolves.toBe('pending')
      await vi.advanceTimersByTimeAsync(1_000)
      await expect(asked).resolves.toBe('unverifiable')
    } finally {
      vi.useRealTimers()
    }
  })
})

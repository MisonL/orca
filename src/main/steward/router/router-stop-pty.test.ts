import { describe, expect, it, vi } from 'vitest'
import { bootLedger, makeRuntime, stopRuntime } from './router-runtime-test-support'
import { createStopRun, detailedStopOf } from './router-stop-run'
import { stopAndSettle } from '../watchdog/stop-and-settle'
import type { LedgerStore } from '../ledger/store'
import type { RuntimePtyStopVerdict } from '../../runtime/pty-stop-without-pane'
import * as s from './runner.test-support'

/**
 * A run's terminal can leave its pane while its process keeps running — the shape the box logged 18
 * times for `a839d6ea` (M5 §4.9, D-M5-10). The stop channel used to answer `failed` every pass for it,
 * so the look could never be ended; these are the three verdicts the host can give instead, and the one
 * answer it must never be allowed to fake.
 */
const RUN = 'run-1'
const PTY = 'pty-1'

function runOf(store: LedgerStore) {
  const run = store.getRun(RUN)
  if (run === null) {
    throw new Error('the fixture left no run to stop')
  }
  return run
}

function stopped(store: LedgerStore) {
  return store.getRun(RUN)?.state ?? 'missing'
}

function termination(store: LedgerStore): number {
  return store.listEvents(RUN).filter((event) => event.kind === 'watchdog-terminated').length
}

// Review batch-97 P3-3: the three layers each had their own test (admission shape, record count,
// settlement payload), so a wrapper added between the stop channel and the settlement could drop the
// evidence and leave all three green. This reads the ledger row a real stop channel produced.
function terminationPayload(store: LedgerStore) {
  const record = store.listEvents(RUN).find((event) => event.kind === 'watchdog-terminated')
  return JSON.parse(record?.payload ?? '{}')
}

function settleStop(store: LedgerStore, runtime: ReturnType<typeof stopRuntime>) {
  return stopAndSettle({
    reask: stubSubmit,
    store,
    run: runOf(store),
    at: s.NOW,
    reason: 'look-timeout',
    detail: 'the look was still running after 30 minutes awake',
    stop: detailedStopOf(store, runtime),
    cardKey: (kind, runId) => `watchdog:${kind}:${runId}`
  })
}

/** The settlement owes the router one question per killed run (M5 §4.11); the stubs below only
 *  have to say it was asked and hand back what a settled claim answers. */
const stubSubmit = async (): Promise<unknown> => ({
  handled: true,
  decisionId: 0,
  reason: 'submitted'
})

describe('stopping a run whose pty holds no pane', () => {
  it('reclaims it with the id the run recorded, on a bounded wait', async () => {
    const { store } = bootLedger()
    // Nothing maps the pty to a pane: the handle lookup can only answer null.
    const asked: [string, number][] = []
    const runtime = stopRuntime(
      makeRuntime({
        stopPtyById: async (ptyId, deadlineMs) => {
          asked.push([ptyId, deadlineMs])
          return 'killed'
        }
      })
    )

    await expect(detailedStopOf(store, runtime)(RUN)).resolves.toEqual({
      stopped: true,
      ptyKilled: true,
      ptyStopReason: 'paneless-pty-stop:killed'
    })
    expect(asked).toHaveLength(1)
    expect(asked[0]?.[0]).toBe(PTY)
    // The deadline is computed from the real clock at the moment of the ask, which is the point of
    // this claim: the wait is derived from now, not a fixed epoch or an unbounded sentinel.
    // ast-grep-ignore: test-no-wall-clock -- the deadline must be an absolute epoch ms derived from the real clock; a fixed time would not prove it is anchored to the ask.
    expect(asked[0]?.[1]).toBeGreaterThan(Date.now())
    // ast-grep-ignore: test-no-wall-clock -- same as above: bounds the wait to the shared 10 s budget.
    expect(asked[0]?.[1]).toBeLessThan(Date.now() + 11_000)
  })

  it('writes the ending through the settlement, with exactly one termination record', async () => {
    const { store } = bootLedger()
    const runtime = stopRuntime(makeRuntime({ stopPtyById: async () => 'killed' }))

    await expect(settleStop(store, runtime)).resolves.toEqual({ kind: 'settled-failed' })
    expect(stopped(store)).toBe('failed')
    // One kill, one record: the pre-stop record is taken back by the settlement that writes the state.
    expect(termination(store)).toBe(1)
    // And that one record says what the host proved, not only what the pass decided to call it.
    expect(terminationPayload(store)).toEqual({
      reason: 'look-timeout',
      detail: 'the look was still running after 30 minutes awake',
      ptyKilled: true,
      ptyStopReason: 'paneless-pty-stop:killed'
    })
  })

  it('asks a person instead of writing an ending when the host proves the pty alive', async () => {
    const { store } = bootLedger()
    const runtime = stopRuntime(makeRuntime({ stopPtyById: async () => 'live' }))

    await expect(detailedStopOf(store, runtime)(RUN)).resolves.toEqual({
      stopped: true,
      ptyKilled: false,
      ptyStopVerdict: 'live',
      ptyStopReason: 'paneless-pty-stop:live'
    })
    await expect(settleStop(store, runtime)).resolves.toEqual({
      kind: 'still-live',
      card: 'stop-unconfirmed'
    })
    // A live worker keeps its state and its record goes: "still running" is the opposite of a kill.
    expect(stopped(store)).toBe('running')
    expect(termination(store)).toBe(0)
    const asked = store.listProjectEvents('p1').find((event) => event.kind === 'interrupted')
    expect(asked).toBeDefined()
    // With no record left, the card is the row that says what the host answered.
    expect(JSON.parse(asked?.payload ?? '{}')).toMatchObject({
      ptyKilled: false,
      ptyStopVerdict: 'live',
      ptyStopReason: 'paneless-pty-stop:live'
    })
  })

  it('leaves the record for the exit to settle when the host cannot prove either way', async () => {
    const { store } = bootLedger()
    const runtime = stopRuntime(makeRuntime({ stopPtyById: async () => 'unverifiable' }))

    await expect(settleStop(store, runtime)).resolves.toEqual({ kind: 'await-exit' })
    expect(stopped(store)).toBe('running')
    expect(termination(store)).toBe(1)
    // The record written before the host answered is the one the answer was merged into.
    expect(terminationPayload(store)).toEqual({
      reason: 'look-timeout',
      detail: 'the look was still running after 30 minutes awake',
      ptyKilled: false,
      ptyStopVerdict: 'unverifiable',
      ptyStopReason: 'paneless-pty-stop:unverifiable'
    })
  })

  it('keeps the loud refusal for a host that cannot stop a pane-less pty', async () => {
    const { store } = bootLedger()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    // No `stopPtyById` at all: an older host must not be read as having stopped anything.
    const runtime = stopRuntime(makeRuntime())

    await expect(createStopRun(store, runtime)(RUN)).resolves.toBe('failed')
    expect(error).toHaveBeenCalledWith(
      `[steward] stop-run ${RUN}: pty ${PTY} maps to no terminal handle, and the run is still in flight`
    )
    expect(stopped(store)).toBe('running')
    expect(termination(store)).toBe(0)
  })

  it('names no process for a run that never recorded a pty', async () => {
    const { store } = bootLedger()
    const stopPtyById = vi.fn(async (): Promise<RuntimePtyStopVerdict> => 'killed')
    store.startRun({
      id: 'run-nopty',
      taskId: 't1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w',
      ptyId: '',
      worktreeId: '/w'
    })
    const runtime = stopRuntime(makeRuntime({ stopPtyById }))

    await expect(createStopRun(store, runtime)('run-nopty')).resolves.toBe('failed')
    expect(stopPtyById).not.toHaveBeenCalled()
  })

  it('does not let a person stop a run the host proves is still running', async () => {
    const { store } = bootLedger()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const runtime = stopRuntime(makeRuntime({ stopPtyById: async () => 'live' }))

    // The detailed channel needs the distinction to write its card; the three-way one is what a
    // person's "Stop" answer consumes, and settling over a live process would close the card that
    // still asks (runner-human's own rule: a stop the runtime could not perform throws).
    await expect(detailedStopOf(store, runtime)(RUN)).resolves.toEqual({
      stopped: true,
      ptyKilled: false,
      ptyStopVerdict: 'live',
      ptyStopReason: 'paneless-pty-stop:live'
    })
    expect(await createStopRun(store, runtime)(RUN)).toBe('failed')
    expect(error).toHaveBeenCalledWith(
      `[steward] stop-run ${RUN}: pty ${PTY} is still running; it was not stopped`
    )
    expect(stopped(store)).toBe('running')
  })

  it('keeps the loud refusal when the host answers that it cannot stop a pane-less pty', async () => {
    const { store } = bootLedger()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const runtime = stopRuntime(makeRuntime({ stopPtyById: async () => null }))

    await expect(createStopRun(store, runtime)(RUN)).resolves.toBe('failed')
    expect(error).toHaveBeenCalledWith(
      `[steward] stop-run ${RUN}: pty ${PTY} maps to no terminal handle, and the run is still in flight`
    )
    expect(stopped(store)).toBe('running')
    expect(termination(store)).toBe(0)
  })

  it('keeps the loud refusal for a host that answers no verdict at all', async () => {
    const { store } = bootLedger()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const runtime = stopRuntime(
      makeRuntime({
        // @ts-expect-error -- a host that breaks its own contract answers no verdict at all
        stopPtyById: async () => undefined
      })
    )

    // Only the three verdicts can be folded into a settlement; anything else is a host that did not
    // answer, which is the refusal above — never a close admitted with an invented verdict.
    await expect(createStopRun(store, runtime)(RUN)).resolves.toBe('failed')
    expect(error).toHaveBeenCalledWith(
      `[steward] stop-run ${RUN}: pty ${PTY} maps to no terminal handle, and the run is still in flight`
    )
    expect(stopped(store)).toBe('running')
    expect(termination(store)).toBe(0)
  })

  it('keeps the loud refusal when asking the host throws', async () => {
    const { store } = bootLedger()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const runtime = stopRuntime(
      makeRuntime({
        stopPtyById: async () => {
          throw new Error('the daemon is not reachable')
        }
      })
    )

    await expect(createStopRun(store, runtime)(RUN)).resolves.toBe('failed')
    expect(error).toHaveBeenCalledWith(
      `[steward] stop-run ${RUN}: asking for pty ${PTY} failed:`,
      expect.any(Error)
    )
    expect(stopped(store)).toBe('running')
    expect(termination(store)).toBe(0)
  })

  it('lets a second stop join the one already asking the host, instead of asking twice', async () => {
    const { store } = bootLedger()
    // The host is held: this is the window the review's P2-2 is about — a pane-less stop waits on the
    // host for its whole budget, and the other watchdog (or a person) can reach the same run inside it.
    let asked = 0
    let release: (verdict: RuntimePtyStopVerdict) => void = () => {}
    const runtime = stopRuntime(
      makeRuntime({
        stopPtyById: () =>
          new Promise<RuntimePtyStopVerdict>((resolve) => {
            asked += 1
            release = resolve
          })
      })
    )
    const detailed = detailedStopOf(store, runtime)

    const first = detailed(RUN)
    const second = detailed(RUN)
    expect(asked).toBe(1)
    // One answer serves both, so both settlements read the same verdict and neither can retract a
    // record the other is relying on.
    release('killed')
    await expect(first).resolves.toEqual({
      stopped: true,
      ptyKilled: true,
      ptyStopReason: 'paneless-pty-stop:killed'
    })
    await expect(second).resolves.toEqual({
      stopped: true,
      ptyKilled: true,
      ptyStopReason: 'paneless-pty-stop:killed'
    })

    // The join is only for the stop in flight: the next round asks again.
    const third = detailed(RUN)
    expect(asked).toBe(2)
    release('live')
    await expect(third).resolves.toEqual({
      stopped: true,
      ptyKilled: false,
      ptyStopVerdict: 'live',
      ptyStopReason: 'paneless-pty-stop:live'
    })
  })
})

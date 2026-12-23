import { describe, expect, it, vi } from 'vitest'
import { bootLedger, makeRuntime, stopRuntime } from './router-runtime-test-support'
import { createStopRun, detailedStopOf } from './router-stop-run'
import { stopAndSettle } from '../watchdog/stop-and-settle'
import type { LedgerStore } from '../ledger/store'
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

function settleStop(store: LedgerStore, runtime: ReturnType<typeof stopRuntime>) {
  return stopAndSettle({
    store,
    run: runOf(store),
    at: s.NOW,
    reason: 'look-timeout',
    detail: 'the look was still running after 30 minutes awake',
    stop: detailedStopOf(store, runtime),
    cardKey: (kind, runId) => `watchdog:${kind}:${runId}`
  })
}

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
      ptyKilled: true
    })
    expect(asked).toHaveLength(1)
    expect(asked[0]?.[0]).toBe(PTY)
    expect(asked[0]?.[1]).toBeGreaterThan(Date.now())
    expect(asked[0]?.[1]).toBeLessThan(Date.now() + 30_000)
  })

  it('writes the ending through the settlement, with exactly one termination record', async () => {
    const { store } = bootLedger()
    const runtime = stopRuntime(makeRuntime({ stopPtyById: async () => 'killed' }))

    await expect(settleStop(store, runtime)).resolves.toEqual({ kind: 'settled-failed' })
    expect(stopped(store)).toBe('failed')
    // One kill, one record: the pre-stop record is taken back by the settlement that writes the state.
    expect(termination(store)).toBe(1)
  })

  it('asks a person instead of writing an ending when the host proves the pty alive', async () => {
    const { store } = bootLedger()
    const runtime = stopRuntime(makeRuntime({ stopPtyById: async () => 'live' }))

    await expect(detailedStopOf(store, runtime)(RUN)).resolves.toEqual({
      stopped: true,
      ptyKilled: false,
      ptyStopVerdict: 'live'
    })
    await expect(settleStop(store, runtime)).resolves.toEqual({
      kind: 'still-live',
      card: 'stop-unconfirmed'
    })
    // A live worker keeps its state and its record goes: "still running" is the opposite of a kill.
    expect(stopped(store)).toBe('running')
    expect(termination(store)).toBe(0)
    expect(store.listProjectEvents('p1').some((event) => event.kind === 'interrupted')).toBe(true)
  })

  it('leaves the record for the exit to settle when the host cannot prove either way', async () => {
    const { store } = bootLedger()
    const runtime = stopRuntime(makeRuntime({ stopPtyById: async () => 'unverifiable' }))

    await expect(settleStop(store, runtime)).resolves.toEqual({ kind: 'await-exit' })
    expect(stopped(store)).toBe('running')
    expect(termination(store)).toBe(1)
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
    const stopPtyById = vi.fn(async () => 'killed' as const)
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
})

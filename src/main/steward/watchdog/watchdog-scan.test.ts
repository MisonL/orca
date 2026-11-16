/**
 * The watchdogs (M4 §6.1, C-M4-20): a run that says nothing for two hours, and a run that talks but
 * every thing it says fails. Both stop the run and both record who stopped it.
 *
 * Every case is written from the ledger's side, because that is where the claim lives: what a person
 * sees afterwards is the run's state, its `watchdog-terminated` event and its card.
 */
import { describe, expect, it, vi } from 'vitest'
import type { LedgerStore } from '../ledger/store'
import { makeStore, NOW, seedRunningRun } from '../router/runner.test-support'
import { stopAndSettleForTests } from './watchdog-scan'
import {
  NO_PROGRESS_GRACE_MINUTES,
  SILENT_STOP_MINUTES,
  startProgressScan,
  startWatchdogScan
} from './watchdog-scan'

const stopped = (): Promise<'stopped'> => Promise.resolve('stopped')

function minute(n: number): number {
  return NOW + n * 60_000
}

function commandEvent(store: LedgerStore, runId: string, exitCode: number, at: number): void {
  store.appendEvent({
    runId,
    kind: 'command',
    payload: JSON.stringify({ command: 'pnpm test', exitCode }),
    at
  })
}

describe('the silent watchdog', () => {
  it('stops a run that recorded nothing for the stop window, and says why', async () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - SILENT_STOP_MINUTES * 60_000
    })
    const stopRun = vi.fn(stopped)
    // Mutation: measure the window from `run.startedAt` only → a run whose last event is recent is
    // killed anyway.
    const killed = await startWatchdogScan({ store, now: NOW, stopRun })
    expect(killed).toEqual(['r1'])
    expect(stopRun).toHaveBeenCalledWith('r1')
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listEvents('r1').at(-1)).toMatchObject({ kind: 'watchdog-terminated' })
    expect(store.listProjectEvents('p1')).toMatchObject([
      { kind: 'interrupted', runId: 'r1', taskId: 't1' }
    ])
  })

  it('leaves a run inside the window, and one that already reported, alone', async () => {
    const store = makeStore()
    // Started long ago, but the worker is still talking: the last thing it did was a minute ago.
    const talkingSince = NOW - (SILENT_STOP_MINUTES + 60) * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: talkingSince })
    store.appendEvent({ runId: 'r1', kind: 'tool', payload: '{}', at: NOW - 60_000 })
    // r1 is the control that proves the window is measured from the last fact, not the start.
    // r2's report is its last fact, inside the window: it said what it did and is winding down.
    // Silent by the clock, but its last fact is the report: it said what it did and is winding down.
    seedRunningRun(store, {
      runId: 'r2',
      taskId: 't1',
      lastEventAt: NOW - (SILENT_STOP_MINUTES + 5) * 60_000
    })
    store.appendEvent({
      runId: 'r2',
      kind: 'report',
      payload: '{}',
      at: NOW - SILENT_STOP_MINUTES * 60_000
    })
    const stopRun = vi.fn(stopped)
    // Mutation: drop the `report` check → a worker that said what it did is killed while its report
    // waits for judging.
    expect(await startWatchdogScan({ store, now: NOW, stopRun })).toEqual([])
    expect(stopRun).not.toHaveBeenCalled()
  })

  it('does not stop the same run twice while its exit is on the way', async () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - SILENT_STOP_MINUTES * 60_000
    })
    const stopRun = vi.fn(stopped)
    await startWatchdogScan({ store, now: NOW, stopRun })
    // The host has not reported the exit yet, so the same run still reads as open. The next pass finds
    // it and must recognise the kill it already made instead of closing the terminal a second time.
    expect(
      await stopAndSettleForTests({ store, now: minute(1), stopRun }, 'r1', 'silent', 'again')
    ).toBe(false)
    // Mutation: drop the `watchdogOf` check → the terminal is closed once a minute for ever.
    expect(stopRun).toHaveBeenCalledTimes(1)
    expect(store.listProjectEvents('p1')).toHaveLength(1)
  })

  it('records the kill even when the host refuses the stop, and says so on the card', async () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - SILENT_STOP_MINUTES * 60_000
    })
    // Mutation: return early on `failed` → a run nobody could stop stays open for ever, and no card
    // ever says the watchdog could not stop it.
    await startWatchdogScan({ store, now: NOW, stopRun: async () => 'failed' })
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listProjectEvents('p1').at(-1)?.payload).toContain('"stop":"failed"')
  })

  it('leaves a run the exit observer settled first exactly as the observer left it', async () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - SILENT_STOP_MINUTES * 60_000
    })
    const stopRun = vi.fn(async () => {
      // The process was already gone: the observer's close landed while the stop was in flight.
      store.finishRun('r1', 'finished', NOW)
      return 'already-ended' as const
    })
    await startWatchdogScan({ store, now: NOW, stopRun })
    // Mutation: write the watchdog settlement regardless of `already-ended` → the observer's ending is
    // overwritten by a kill that never happened.
    expect(store.getRun('r1')?.state).toBe('finished')
    expect(store.listEvents('r1').some((e) => e.kind === 'watchdog-terminated')).toBe(false)
  })

  it('judges each run on its own history, never on another run of the same task', async () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'old', taskId: 't1', lastEventAt: NOW - 3_600_000 })
    store.finishRun('old', 'finished', NOW - 3_000_000)
    seedRunningRun(store, { runId: 'new', taskId: 't1', lastEventAt: NOW - 60_000 })
    // Mutation: key the judgement on the task's newest run/plate → the live run is killed because an
    // older run of the same task was silent.
    expect(await startWatchdogScan({ store, now: NOW, stopRun: vi.fn(stopped) })).toEqual([])
  })
})

describe('the no-progress watchdog', () => {
  it('stops a run whose last three commands all failed, once the grace has passed', async () => {
    const store = makeStore()
    const plate = NOW - (NO_PROGRESS_GRACE_MINUTES + 1) * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, code] of [1, 2, 127].entries()) {
      commandEvent(store, 'r1', code, plate + index * 1000)
    }
    const stopRun = vi.fn(stopped)
    // Mutation: drop the grace window → the run is killed while its first failing command is still
    // being retried by the worker itself.
    expect(await startProgressScan({ store, now: NOW, stopRun })).toEqual(['r1'])
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listProjectEvents('p1').at(-1)?.payload).toContain('"reason":"no-progress"')
  })

  it('does not stop a run that recovered: a success breaks the streak', async () => {
    const store = makeStore()
    const plate = NOW - (NO_PROGRESS_GRACE_MINUTES + 1) * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, code] of [1, 1, 0, 1].entries()) {
      commandEvent(store, 'r1', code, plate + index * 1000)
    }
    // Mutation: count failures instead of a trailing streak → any long run with three failures in its
    // history is killed.
    expect(await startProgressScan({ store, now: NOW, stopRun: vi.fn(stopped) })).toEqual([])
  })

  it('does not stop a run whose commands cannot be read', async () => {
    const store = makeStore()
    const plate = NOW - (NO_PROGRESS_GRACE_MINUTES + 1) * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, payload] of ['not json', '{}', '{}'].entries()) {
      store.appendEvent({ runId: 'r1', kind: 'command', payload, at: plate + index * 1000 })
    }
    // Mutation: treat an unreadable exit code as a failure → a payload-shape change kills every run.
    expect(await startProgressScan({ store, now: NOW, stopRun: vi.fn(stopped) })).toEqual([])
  })

  it('leaves a run alone inside its grace window', async () => {
    const store = makeStore()
    const plate = NOW - 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const index of [0, 1, 2]) {
      commandEvent(store, 'r1', 1, plate + index * 1000)
    }
    expect(await startProgressScan({ store, now: NOW, stopRun: vi.fn(stopped) })).toEqual([])
  })
})

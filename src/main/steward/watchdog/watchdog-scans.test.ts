/**
 * The watchdogs (M4 §8.1, C-M4-20 / C-M4-22): a run that says nothing, and a run that talks but every
 * thing it says fails. Both alert first and stop later, and both stop through the one settlement that
 * owns the four outcomes C-M4-22 defines.
 *
 * Every case is written from the ledger's side, because that is where the claim lives: what a person
 * sees afterwards is the run's state, its `watchdog-terminated` event and its card.
 */
import { describe, expect, it, vi } from 'vitest'
import { addStewardChangeListener } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import { makeStore, NOW, seedRunningRun, stubRouterSubmit } from '../router/runner.test-support'
import type { StopAdmission } from './stop-and-settle'
import { startProgressScan } from './progress-watchdog'
import { startWatchdogScan } from './stall-watchdog'
import {
  PROGRESS_STOP_DELAY_MINUTES,
  SILENT_ALERT_MINUTES,
  SILENT_STOP_MINUTES,
  STALL_STOP_DELAY_MINUTES
} from './watchdog-scan'

/** A host that proved the process died: the only answer that lets a run be settled `failed`. */
const killed = (): Promise<StopAdmission> => Promise.resolve({ stopped: true, ptyKilled: true })
const stillLive = (): Promise<StopAdmission> =>
  Promise.resolve({ stopped: true, ptyKilled: false, ptyStopVerdict: 'live' })
const unverifiable = (): Promise<StopAdmission> =>
  Promise.resolve({ stopped: true, ptyKilled: false, ptyStopVerdict: 'unverifiable' })

function commandEvent(store: LedgerStore, runId: string, exitCode: number, at: number): void {
  store.appendEvent({
    runId,
    kind: 'command',
    payload: JSON.stringify({ command: 'pnpm test', exitCode }),
    at
  })
}

/**
 * A run that started long ago and whose last event was `plate`: `seedRunningRun` starts the run at its
 * plate, which is right for the silent watchdog but hides a grace measured from the start.
 */
function seedLongRun(store: LedgerStore, runId: string, startedAt: number, plate: number): void {
  seedRunningRun(store, { runId, taskId: 't1', lastEventAt: startedAt })
  store.appendEvent({ runId, kind: 'tool', payload: '{}', at: plate })
}

function silentRun(store: LedgerStore, minutesSilent: number, runId = 'r1'): void {
  seedRunningRun(store, { runId, taskId: 't1', lastEventAt: NOW - minutesSilent * 60_000 })
}

describe('the stall watchdog', () => {
  it('alerts at N minutes and kills nothing', async () => {
    const store = makeStore()
    silentRun(store, SILENT_ALERT_MINUTES)
    const stopRun = vi.fn(killed)
    // Mutation: alert and kill at the same threshold → the grace M is gone and a slow worker dies at N.
    expect(await startWatchdogScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      []
    )
    expect(stopRun).not.toHaveBeenCalled()
    expect(store.getRun('r1')?.state).toBe('running')
    expect(store.listProjectEvents('p1')).toMatchObject([{ kind: 'stalled', runId: 'r1' }])
  })

  it('stops a run that is still silent at N + M, and says who stopped it', async () => {
    const store = makeStore()
    silentRun(store, SILENT_STOP_MINUTES)
    // Mutation: drop the settle → the run stays `running` and the card claims a kill that never came.
    expect(
      await startWatchdogScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual(['r1'])
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listEvents('r1').at(-1)).toMatchObject({ kind: 'watchdog-terminated' })
    expect(store.listProjectEvents('p1').at(-1)).toMatchObject({ kind: 'interrupted', runId: 'r1' })
  })

  it('keeps the last minute of the window open, and drops the alert-relative grace', async () => {
    const store = makeStore()
    // The plate sits one minute short of N+M: the alert already exists (it was written a pass ago),
    // and another M minutes since the alert have not passed. Neither stage may fire.
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 180 * 60_000 })
    store.appendEvent({ runId: 'r1', kind: 'tool', payload: '{}', at: NOW - 3 * 60_000 })
    const stopRun = vi.fn(killed)
    // Mutation: alert and kill at one threshold → M is gone and the run dies at N.
    expect(await startWatchdogScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      []
    )
    expect(stopRun).not.toHaveBeenCalled()
    silentRun(store, SILENT_STOP_MINUTES, 'r2')
    // r2's plate is past N+M and its last event was three minutes ago, so the alert-relative grace is
    // still open. Design §8.1 (line 465) makes the plate the criterion — not the progress watchdog's
    // alert age — so r2 is stopped now. Mutation: add that alert-age grace here → r2 survives another
    // M minutes it was never promised, and this assertion sees [].
    expect(await startWatchdogScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      ['r2']
    )
  })

  it('leaves a run inside the window, and one that already reported, alone', async () => {
    const store = makeStore()
    silentRun(store, SILENT_ALERT_MINUTES - 1)
    // Silent past N, but its last fact is the report: it said what it did and is winding down.
    const reportedAt = NOW - SILENT_STOP_MINUTES * 60_000
    seedRunningRun(store, { runId: 'r2', taskId: 't1', lastEventAt: reportedAt })
    store.appendEvent({ runId: 'r2', kind: 'report', payload: '{}', at: reportedAt + 60_000 })
    store.appendEvent({ runId: 'r2', kind: 'tool', payload: '{}', at: reportedAt + 120_000 })
    const stopRun = vi.fn(killed)
    // Mutation: drop the `report` check → a worker that said what it did is killed while its report
    // waits for judging.
    expect(await startWatchdogScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      []
    )
    expect(stopRun).not.toHaveBeenCalled()
  })

  it('measures silence from the last event, not from the start', async () => {
    const store = makeStore()
    // Started long ago, but the worker is still talking: the last thing it did was a minute ago.
    const talkingSince = NOW - (SILENT_STOP_MINUTES + 60) * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: talkingSince })
    store.appendEvent({ runId: 'r1', kind: 'tool', payload: '{}', at: NOW - 60_000 })
    // Mutation: use `run.startedAt` as the plate → a long-lived working run is killed.
    expect(
      await startWatchdogScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual([])
  })

  it('does not try the same kill twice while the exit is on the way', async () => {
    const store = makeStore()
    silentRun(store, SILENT_STOP_MINUTES)
    const stopRun = vi.fn(unverifiable)
    await startWatchdogScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })
    // `unverifiable` records the termination and waits for the exit; the run is still open until then.
    expect(
      await startWatchdogScan({ store, now: NOW + 60_000, stopRun, submit: stubRouterSubmit })
    ).toEqual([])
    // Mutation: drop the `watchdogOf` guard → the terminal is closed once a minute for ever.
    expect(stopRun).toHaveBeenCalledTimes(1)
    expect(store.listEvents('r1').filter((e) => e.kind === 'watchdog-terminated')).toHaveLength(1)
  })

  it('judges each run on its own history, never on another run of the same task', async () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'old', taskId: 't1', lastEventAt: NOW - 3_600_000 })
    store.finishRun('old', 'finished', NOW - 3_000_000)
    seedRunningRun(store, { runId: 'new', taskId: 't1', lastEventAt: NOW - 60_000 })
    // Mutation: key the judgement on the task's newest run/plate → the live run is killed because an
    // older run of the same task was silent.
    expect(
      await startWatchdogScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual([])
  })

  it('stops the second attempt of a task too, without reading any card', async () => {
    const store = makeStore()
    // The first attempt already got its card (under its own run) and was settled.
    seedRunningRun(store, { runId: 'attempt-1', taskId: 't1', lastEventAt: NOW - 7_200_000 })
    await startWatchdogScan({
      store,
      now: NOW - 6_000_000,
      stopRun: vi.fn(killed),
      submit: stubRouterSubmit
    })
    seedRunningRun(store, {
      runId: 'attempt-2',
      taskId: 't1',
      lastEventAt: NOW - SILENT_STOP_MINUTES * 60_000
    })
    // Mutation: read a per-task `stall:<taskId>` card as the criterion → attempt-2 finds attempt-1's
    // card and is never stopped.
    expect(
      await startWatchdogScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual(['attempt-2'])
  })
})

describe('the report that is a gate, not a reset', () => {
  it('is never stopped, however long it stays quiet', async () => {
    const store = makeStore()
    // The report is the run's last fact, and it is far past N+M: the report's own judging is the
    // router's job.
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 7_200_000 })
    store.appendEvent({ runId: 'r1', kind: 'report', payload: '{}', at: NOW - 7_200_000 })
    const stopRun = vi.fn(killed)
    // Mutation: treat `report` as an event like any other → a worker that said what it did and is
    // winding down is killed while its report waits to be judged.
    expect(await startWatchdogScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      []
    )
    expect(
      await startWatchdogScan({ store, now: NOW + 3_600_000, stopRun, submit: stubRouterSubmit })
    ).toEqual([])
    expect(stopRun).not.toHaveBeenCalled()
    expect(store.getRun('r1')?.state).toBe('running')
  })

  it('does not hide the next attempt of the same task', async () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'attempt-1', taskId: 't1', lastEventAt: NOW - 7_200_000 })
    store.appendEvent({ runId: 'attempt-1', kind: 'report', payload: '{}', at: NOW - 7_000_000 })
    silentRun(store, SILENT_STOP_MINUTES, 'attempt-2')
    // Mutation: read the task's newest report instead of this run's → attempt-2 is never stopped
    // because its predecessor reported.
    expect(
      await startWatchdogScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual(['attempt-2'])
  })
})

describe('C-M4-22 against the rest of the scan', () => {
  it("ask a run's stop once and record it once", async () => {
    const store = makeStore()
    silentRun(store, SILENT_STOP_MINUTES)
    const terminations = () =>
      store.listEvents('r1').filter((e) => e.kind === 'watchdog-terminated')
    const stopRun = vi.fn(killed)
    // A ledger that wrote a `prompt` row for every run once wrote two terminations for this one kill.
    expect(await startWatchdogScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      ['r1']
    )
    expect(stopRun).toHaveBeenCalledTimes(1)
    // Mutation: let the settlement write its record beside one already on file → two, for one kill.
    expect(terminations(), 'one kill is one record').toHaveLength(1)
    expect(store.getRun('r1')?.state).toBe('failed')
  })

  it('never ask a run that ended at the same instant its alarm came due', async () => {
    const store = makeStore()
    // This run answered its progress alert and then finished on its own — no watchdog ever asked for
    // its stop, so the ledger holds no record and no report: only the state says it is over.
    const plate = NOW - 10 * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, code] of [1, 2, 127].entries()) {
      commandEvent(store, 'r1', code, plate + index)
    }
    store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'progress-stalled',
      dedupeKey: 'progress-stalled:r1',
      payload: '{}',
      runId: 'r1',
      taskId: 't1',
      at: NOW
    })
    store.finishRun('r1', 'finished', NOW + 60_000)
    // `listRuns({ onlyOpen: true })` already narrows to in-flight runs, so a finished run never reaches
    // the scans in the first place; this assertion pins that, because the scans must not lean on it.
    expect(store.listRuns({ onlyOpen: true }).map((run) => run.id)).toEqual([])
    const stopRun = vi.fn(killed)
    // Mutation: `judgeable` drops its state check (any run that never reported is judged) → the ended
    // run's stop is asked again, and `writeTerminal`'s `already-settled` branch records a termination
    // for an ending that was not the steward's.
    // The race a pass really meets: the alert's grace ran out while the exit was landing, so the run is
    // due for a kill and is over at the same moment.
    expect(
      await startProgressScan({ store, now: NOW + 30 * 60_000, stopRun, submit: stubRouterSubmit })
    ).toEqual([])
    expect(
      await startWatchdogScan({ store, now: NOW + 3_600_000, stopRun, submit: stubRouterSubmit })
    ).toEqual([])
    expect(stopRun).not.toHaveBeenCalled()
    expect(store.getRun('r1')?.state).toBe('finished')
    expect(store.listEvents('r1').filter((e) => e.kind === 'watchdog-terminated')).toEqual([])
  })
})

describe('C-M4-22: what the host said decides what is written', () => {
  it('a proven kill settles the run failed', async () => {
    const store = makeStore()
    silentRun(store, SILENT_STOP_MINUTES)
    expect(
      await startWatchdogScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual(['r1'])
    expect(store.getRun('r1')?.state).toBe('failed')
  })

  it('a host that says the process is live writes no state and asks a person', async () => {
    const store = makeStore()
    silentRun(store, SILENT_STOP_MINUTES)
    expect(
      await startWatchdogScan({
        store,
        now: NOW,
        stopRun: vi.fn(stillLive),
        submit: stubRouterSubmit
      })
    ).toEqual([])
    // Mutation: treat `'stopped'` as "dead" (v3's shape) → the run becomes `failed` beside a live
    // worker, and the router starts a replacement on the same worktree.
    expect(store.getRun('r1')?.state).toBe('running')
    // Nothing records "the steward tried to kill this": the process is alive, and a record left behind
    // would settle the run `failed` whenever it finishes normally (mutation: keep the record).
    expect(store.listEvents('r1').filter((e) => e.kind === 'watchdog-terminated')).toEqual([])
    expect(store.listProjectEvents('p1').map((e) => e.kind)).toContain('interrupted')
    expect(store.listProjectEvents('p1').at(-1)?.payload).toContain('still alive')
  })

  it('an unverifiable kill records why and waits for the exit to settle it', async () => {
    const store = makeStore()
    silentRun(store, SILENT_STOP_MINUTES)
    expect(
      await startWatchdogScan({
        store,
        now: NOW,
        stopRun: vi.fn(unverifiable),
        submit: stubRouterSubmit
      })
    ).toEqual([])
    // The termination is written, the state is not: the exit observer closes the run, and settles it
    // `failed` because the record is already there.
    expect(store.getRun('r1')?.state).toBe('running')
    expect(store.listEvents('r1').at(-1)).toMatchObject({ kind: 'watchdog-terminated' })
    store.finishRun('r1', 'finished', NOW + 1)
    expect(store.getRun('r1')?.state).toBe('failed')
  })

  it('a runtime that refuses the stop writes no state, and a throwing stop does not abort the pass', async () => {
    const store = makeStore()
    silentRun(store, SILENT_STOP_MINUTES)
    silentRun(store, SILENT_STOP_MINUTES, 'r2')
    const stopRun = vi.fn(async (runId: string): Promise<StopAdmission> => {
      if (runId === 'r2') {
        throw new Error('the runtime is gone')
      }
      return { stopped: false, kind: 'failed' }
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await startWatchdogScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      []
    )
    // Mutation: let a refused (or throwing) stop settle the run → the ledger claims a failed run
    // whose process nobody stopped, and the next attempt starts beside it. Mutation: drop the catch →
    // this call rejects and r2 is never judged.
    expect(store.getRun('r1')?.state).toBe('running')
    expect(store.getRun('r2')?.state).toBe('running')
    expect(stopRun).toHaveBeenCalledWith('r2')
    // A stop that never happened is not a stop the host could not verify: no card, no state, and no
    // termination record that would misreport a later clean exit (mutation: keep the record).
    expect(store.listProjectEvents('p1')).toEqual([])
    expect(store.listEvents('r1').filter((e) => e.kind === 'watchdog-terminated')).toEqual([])
    expect(store.listEvents('r2').filter((e) => e.kind === 'watchdog-terminated')).toEqual([])
  })

  it('an old three-way "stopped" can never prove a kill', async () => {
    const store = makeStore()
    silentRun(store, SILENT_STOP_MINUTES)
    // Mutation: read `'stopped'` as `ptyKilled: true` → the M3 callers' answer silently becomes proof
    // of death, which is exactly the assumption C-M4-22 rejected.
    await startWatchdogScan({
      store,
      now: NOW,
      stopRun: async () => 'stopped',
      submit: stubRouterSubmit
    })
    expect(store.getRun('r1')?.state).toBe('running')
    expect(store.listEvents('r1').at(-1)).toMatchObject({ kind: 'watchdog-terminated' })
  })
})

describe('the progress watchdog', () => {
  it('announces the silence alert on the change feed', async () => {
    const store = makeStore()
    silentRun(store, SILENT_ALERT_MINUTES)
    const heard: [string, string | undefined][] = []
    const stop = addStewardChangeListener((scope, projectId) => {
      heard.push([scope, projectId])
    })
    try {
      await startWatchdogScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    } finally {
      stop()
    }
    // Mutation: write the card without announcing → the badge and every paired desktop wait for an
    // unrelated change, and the one alert that exists to reach a person who is not looking is the
    // one that goes unheard.
    expect(heard).toContainEqual(['decision', 'p1'])
  })

  it('announces the progress alert on the change feed', async () => {
    const store = makeStore()
    const plate = NOW - 10 * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, code] of [1, 2, 127].entries()) {
      commandEvent(store, 'r1', code, plate + index * 1000)
    }
    const heard: [string, string | undefined][] = []
    const stop = addStewardChangeListener((scope, projectId) => {
      heard.push([scope, projectId])
    })
    try {
      await startProgressScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    } finally {
      stop()
    }
    // Same rule as the silence alert: stage one writes the card and nothing else, so without the
    // announcement a stalled run asks a question nobody hears until the next ledger change.
    expect(heard).toContainEqual(['decision', 'p1'])
  })

  it('announces the stop card on both settlement paths', async () => {
    const heardFor = async (
      answer: () => Promise<StopAdmission>
    ): Promise<[string, string | undefined][]> => {
      const store = makeStore()
      silentRun(store, SILENT_STOP_MINUTES)
      const heard: [string, string | undefined][] = []
      const stop = addStewardChangeListener((scope, projectId) => {
        heard.push([scope, projectId])
      })
      try {
        await startWatchdogScan({
          store,
          now: NOW,
          stopRun: vi.fn(answer),
          submit: stubRouterSubmit
        })
      } finally {
        stop()
      }
      return heard
    }
    // A proven kill settles the run and writes its card in one pass; a live process writes only the
    // card. Mutation: announce on neither → both leaves the person's only record unheard.
    expect(await heardFor(killed)).toContainEqual(['decision', 'p1'])
    expect(await heardFor(stillLive)).toContainEqual(['decision', 'p1'])
  })

  it('alerts on a streak of failures after a long run, and only kills after its grace', async () => {
    const store = makeStore()
    // The run is three hours old and its plate is 40 minutes old — both longer than L — so a grace
    // measured from either would kill it on this very first pass, before anyone was ever asked.
    const plate = NOW - 40 * 60_000
    seedLongRun(store, 'r1', NOW - 180 * 60_000, plate)
    for (const [index, code] of [1, 2, 127].entries()) {
      commandEvent(store, 'r1', code, plate + index * 1000)
    }
    const stopRun = vi.fn(killed)
    // Mutation: measure the grace from the run's start or its plate, or kill at the first streak →
    // 3-hour-old runs are killed on this pass, before anyone was ever asked.
    expect(await startProgressScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      []
    )
    expect(stopRun).not.toHaveBeenCalled()
    expect(store.listProjectEvents('p1')).toMatchObject([{ kind: 'progress-stalled', runId: 'r1' }])
    // And the second pass is the alert's own age, not the run's: L has not passed since it was written.
    expect(await startProgressScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      []
    )
    expect(stopRun).not.toHaveBeenCalled()
  })

  it('stops the run once its alert has stood for L minutes with nothing new', async () => {
    const store = makeStore()
    const plate = NOW - 10 * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, code] of [1, 2, 127].entries()) {
      commandEvent(store, 'r1', code, plate + index * 1000)
    }
    // First pass: stage one only.
    expect(
      await startProgressScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual([])
    // L minutes after the alert, still nothing: the stop is now the answer.
    const later = NOW + PROGRESS_STOP_DELAY_MINUTES * 60_000
    const stopRun = vi.fn(killed)
    // Mutation: measure L from the run's plate instead of the alert → a long run that only just
    // started failing is killed on the first pass, and this assertion sees ['r1'] above.
    expect(
      await startProgressScan({ store, now: later, stopRun, submit: stubRouterSubmit })
    ).toEqual(['r1'])
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listProjectEvents('p1').at(-1)?.payload).toContain('"reason":"no-progress"')
  })

  it('gives the grace again to a worker that acted on the alert', async () => {
    const store = makeStore()
    const plate = NOW - 10 * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, code] of [1, 2, 127].entries()) {
      commandEvent(store, 'r1', code, plate + index * 1000)
    }
    await startProgressScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    // Something new happened well after the alert: it answered the question by acting.
    store.appendEvent({ runId: 'r1', kind: 'tool', payload: '{}', at: NOW + 25 * 60_000 - 60_000 })
    // Mutation: measure L from the alert alone → a run that is visibly working again is killed.
    expect(
      await startProgressScan({
        store,
        now: NOW + PROGRESS_STOP_DELAY_MINUTES * 60_000,
        stopRun: vi.fn(killed),
        submit: stubRouterSubmit
      })
    ).toEqual([])
  })

  it('does not stop a run that recovered: a success breaks the streak', async () => {
    const store = makeStore()
    const plate = NOW - (PROGRESS_STOP_DELAY_MINUTES + 1) * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, code] of [1, 1, 0, 1].entries()) {
      commandEvent(store, 'r1', code, plate + index * 1000)
    }
    // Mutation: count failures instead of a trailing streak → any long run with three failures in its
    // history is killed.
    expect(
      await startProgressScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual([])
  })

  it('does not stop a run whose commands cannot be read', async () => {
    const store = makeStore()
    const plate = NOW - (PROGRESS_STOP_DELAY_MINUTES + 1) * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, payload] of ['not json', '{}', '{}'].entries()) {
      store.appendEvent({ runId: 'r1', kind: 'command', payload, at: plate + index * 1000 })
    }
    // Mutation: treat an unreadable exit code as a failure → a payload-shape change kills every run.
    expect(
      await startProgressScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual([])
  })

  it('leaves a run alone inside its grace window', async () => {
    const store = makeStore()
    const plate = NOW - 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const index of [0, 1, 2]) {
      commandEvent(store, 'r1', 1, plate + index * 1000)
    }
    expect(
      await startProgressScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubRouterSubmit })
    ).toEqual([])
  })
})

describe('the numbers the design names', () => {
  it('keeps the alert and the kill STALL_STOP_DELAY_MINUTES apart', () => {
    expect(SILENT_ALERT_MINUTES).toBe(120)
    expect(STALL_STOP_DELAY_MINUTES).toBe(30)
    expect(SILENT_STOP_MINUTES).toBe(150)
  })
})

describe('a stop that fails', () => {
  it('abandons only that run and keeps judging the rest of the pass', async () => {
    const store = makeStore()
    silentRun(store, SILENT_STOP_MINUTES)
    silentRun(store, SILENT_STOP_MINUTES, 'r2')
    const stopRun = vi.fn(async (runId: string): Promise<StopAdmission> => {
      if (runId === 'r1') {
        throw new Error('the terminal is gone')
      }
      return { stopped: true, ptyKilled: true }
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // Mutation: drop the catch around `stopRun` → the first run's throw rejects the whole pass and r2
    // is never settled.
    expect(await startWatchdogScan({ store, now: NOW, stopRun, submit: stubRouterSubmit })).toEqual(
      ['r2']
    )
    expect(store.getRun('r2')?.state).toBe('failed')
  })
})

describe('a machine that slept (M4 §8.1 ruling)', () => {
  it('does not turn the machine’s sleep into the run’s silence', async () => {
    const store = makeStore()
    // Eight hours on the wall, five minutes of it awake: the laptop slept, the run did not.
    silentRun(store, 8 * 60)
    const stopRun = vi.fn(killed)
    // Mutation: judge with the wall clock → the first scan after the wake kills a run that was in
    // flight the whole time, settles it `failed`, and bills the day for it.
    expect(
      await startWatchdogScan({
        store,
        now: NOW,
        awakeSince: () => 5 * 60_000,
        stopRun,
        submit: stubRouterSubmit
      })
    ).toEqual([])
    expect(stopRun).not.toHaveBeenCalled()
    expect(store.getRun('r1')?.state).toBe('running')
    expect(store.listProjectEvents('p1')).toEqual([])
  })

  it('still alerts on the awake part of the silence', async () => {
    const store = makeStore()
    silentRun(store, 8 * 60)
    // Mutation: skip the scan entirely after a wake → a run that really did go quiet before the
    // sleep (130 awake minutes here) never gets its alert.
    const awakeSince = (): number => (SILENT_ALERT_MINUTES + 10) * 60_000
    expect(
      await startWatchdogScan({
        store,
        now: NOW,
        awakeSince,
        stopRun: vi.fn(killed),
        submit: stubRouterSubmit
      })
    ).toEqual([])
    expect(store.listProjectEvents('p1')).toMatchObject([{ kind: 'stalled', runId: 'r1' }])
  })

  it('does not spend the progress grace on the machine’s sleep', async () => {
    const store = makeStore()
    const plate = NOW - 10 * 60_000
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: plate })
    for (const [index, code] of [1, 2, 127].entries()) {
      commandEvent(store, 'r1', code, plate + index * 1000)
    }
    expect(
      await startProgressScan({
        store,
        now: NOW,
        awakeSince: () => 10 * 60_000,
        stopRun: vi.fn(),
        submit: stubRouterSubmit
      })
    ).toEqual([])
    // Seven hours later on the wall, but the machine only stayed awake half of L after the alert.
    const stopRun = vi.fn(killed)
    // Mutation: measure the grace with the wall `now` → a sleep eats the worker's whole grace and the
    // first pass after the wake kills it with nothing ever having been answered.
    const sleptNow = NOW + PROGRESS_STOP_DELAY_MINUTES * 60_000 + 7 * 60 * 60_000
    expect(
      await startProgressScan({
        store,
        now: sleptNow,
        awakeSince: () => (PROGRESS_STOP_DELAY_MINUTES / 2) * 60_000,
        stopRun,
        submit: stubRouterSubmit
      })
    ).toEqual([])
    expect(stopRun).not.toHaveBeenCalled()
    expect(store.getRun('r1')?.state).toBe('running')
    // ... and once the awake grace really has passed, the stop is the answer.
    expect(
      await startProgressScan({
        store,
        now: sleptNow,
        awakeSince: () => PROGRESS_STOP_DELAY_MINUTES * 60_000,
        stopRun,
        submit: stubRouterSubmit
      })
    ).toEqual(['r1'])
  })
})

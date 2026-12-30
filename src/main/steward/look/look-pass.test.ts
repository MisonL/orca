import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RouterTrigger, StewardRunOutcome } from '../../../shared/steward-m3-types'
import { makeStore } from '../router/runner.test-support'
import { addStewardChangeListener } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import { runLookPassOnce, startLookScan } from './look-pass'

const NOW = new Date(2026, 11, 9, 12).getTime()
const MINUTE = 60_000

function project(store: LedgerStore): void {
  store.upsertProject({ id: 'p1', kind: 'git', worktreeId: '/w', permissionLevel: 'standard' })
}

function run(
  store: LedgerStore,
  id: string,
  state: 'running' | 'finished' | 'failed' = 'finished'
): void {
  store.createTask({
    id: `task:${id}`,
    projectId: 'p1',
    goal: 'look',
    acceptance: '{}',
    source: 'look-around'
  })
  store.startRun({
    id,
    taskId: `task:${id}`,
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/w',
    environmentId: '/w'
  })
  if (state !== 'running') {
    store.finishRun(id, state, Date.now())
  }
}

function pending(store: LedgerStore, id: string): number {
  return store.claimTrigger({
    projectId: 'p1',
    taskId: `task:${id}`,
    runId: id,
    triggerId: `ending:${id}`,
    inputJson: '{}'
  }).id
}

function outcome(
  store: LedgerStore,
  id: string,
  value: StewardRunOutcome['outcome'],
  decisionId = pending(store, id)
): void {
  store.settleAcceptance({
    decisionId,
    outcome: {
      runId: id,
      taskId: `task:${id}`,
      outcome: value,
      evidenceJson: '{}',
      decidedBy: 'auto',
      at: Date.now()
    }
  })
}

function inputFor(store: LedgerStore, over: Partial<Parameters<typeof runLookPassOnce>[0]> = {}) {
  const submitted: RouterTrigger[] = []
  const input: Parameters<typeof runLookPassOnce>[0] = {
    store,
    settings: () => ({ enabled: true }),
    now: Date.now,
    awakeSince: (wall) => Date.now() - wall,
    stopRun: async () => ({ stopped: true, ptyKilled: true }),
    submit: async (trigger) => {
      submitted.push(trigger)
    },
    ...over
  }
  return { input, submitted }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('look pass', () => {
  it('records one trigger per day even when the budget refuses without creating a run', async () => {
    const store = makeStore()
    project(store)
    const { input, submitted } = inputFor(store)
    await runLookPassOnce(input)
    await runLookPassOnce(input)
    expect(submitted).toMatchObject([{ source: 'look-around', originKey: 'look:p1:2026-12-09' }])
    expect(store.listTriggersByOrigin('p1', 'look:p1:2026-12-09')).toHaveLength(1)
    // The delivered row ends `accepted` (IM's rule): only a resolved handoff turns it over.
    expect(store.getTrigger('look:p1:2026-12-09')?.state).toBe('accepted')
    expect(store.listRuns()).toEqual([])
    expect(store.getLookState('p1')?.failureStreak ?? 0).toBe(0)
    vi.setSystemTime(new Date(2026, 11, 12, 12))
    await runLookPassOnce(input)
    expect(submitted.map((trigger) => trigger.id)).toEqual([
      'look:p1:2026-12-09',
      'look:p1:2026-12-12'
    ])
  })

  it('opens a new slot every six hours when the profile asks for hourly6', async () => {
    const store = makeStore()
    project(store)
    const { input, submitted } = inputFor(store, {
      settings: () => ({ enabled: true, cadence: 'hourly6' })
    })

    await runLookPassOnce(input)
    expect(submitted.map((trigger) => trigger.id)).toEqual(['look:p1:2026-12-09-12'])

    // Still inside the 12:00–18:00 window: the same slot is spent, nothing new fires.
    vi.setSystemTime(new Date(2026, 11, 9, 17, 30))
    await runLookPassOnce(input)
    expect(submitted.map((trigger) => trigger.id)).toEqual(['look:p1:2026-12-09-12'])

    // The next window opens at 18:00, and it is a slot of its own.
    vi.setSystemTime(new Date(2026, 11, 9, 18, 1))
    await runLookPassOnce(input)
    expect(submitted.map((trigger) => trigger.id)).toEqual([
      'look:p1:2026-12-09-12',
      'look:p1:2026-12-09-18'
    ])
  })

  // Final review F3: the day's row is recorded before the router is asked, so a crash or a throwing
  // submit between the write and the claim leaves a `delivery-pending` row — the next pass must
  // redeliver it instead of burning the day silently.
  it('redelivers a day slot whose handoff never resolved, and only once', async () => {
    const store = makeStore()
    project(store)
    const originKey = 'look:p1:2026-12-09'
    store.recordTrigger({
      id: originKey,
      projectId: 'p1',
      source: 'look-around',
      externalId: originKey,
      originKey,
      summary: 'look',
      state: { kind: 'delivery-pending' },
      at: NOW
    })
    const { input, submitted } = inputFor(store)

    await runLookPassOnce(input)

    expect(submitted).toMatchObject([{ source: 'look-around', originKey }])
    expect(store.getTrigger(originKey)?.state).toBe('accepted')
    // Delivered now; later passes leave it alone.
    await runLookPassOnce(input)
    expect(submitted).toHaveLength(1)
  })

  it('never redelivers a day slot the router already took', async () => {
    const store = makeStore()
    project(store)
    const originKey = 'look:p1:2026-12-09'
    store.recordTrigger({
      id: originKey,
      projectId: 'p1',
      source: 'look-around',
      externalId: originKey,
      originKey,
      summary: 'look',
      state: { kind: 'accepted' },
      at: NOW
    })
    const { input, submitted } = inputFor(store)

    await runLookPassOnce(input)

    expect(submitted).toEqual([])
  })

  it('never redelivers a day slot an admission recorded as skipped', async () => {
    const store = makeStore()
    project(store)
    const originKey = 'look:p1:2026-12-09'
    store.recordTrigger({
      id: originKey,
      projectId: 'p1',
      source: 'look-around',
      externalId: originKey,
      originKey,
      summary: 'look',
      state: { kind: 'skipped', reason: 'prerequisite-missing' },
      at: NOW
    })
    const { input, submitted } = inputFor(store)

    await runLookPassOnce(input)

    // Only the crash window (delivery-pending) is redelivered; a recorded verdict stands.
    expect(submitted).toEqual([])
  })

  it('expires a day slot left delivery-pending after its day, never replaying it', async () => {
    const store = makeStore()
    project(store)
    store.recordTrigger({
      id: 'look:p1:2026-12-08',
      projectId: 'p1',
      source: 'look-around',
      externalId: 'look:p1:2026-12-08',
      originKey: 'look:p1:2026-12-08',
      summary: 'look',
      state: { kind: 'delivery-pending' },
      at: NOW - 24 * 60 * MINUTE
    })
    const { input, submitted } = inputFor(store)

    await runLookPassOnce(input)

    // Yesterday's slot is hygiene, not work: it is closed as expired, never replayed.
    expect(store.getTrigger('look:p1:2026-12-08')).toMatchObject({
      state: 'skipped',
      skipReason: 'expired'
    })
    expect(submitted.map((trigger) => trigger.id)).toEqual(['look:p1:2026-12-09'])
  })

  // The silent-stall hardening: a stop that never concludes past the cap must surface as a system
  // health card once the margin passes — refused stays transient, a permanent refusal does not.
  it('reports a look whose stop keeps being refused past the cap, once', async () => {
    const store = makeStore()
    project(store)
    run(store, 'stuck', 'running')
    const { input } = inputFor(store, {
      stopRun: async () => ({ stopped: false, kind: 'failed' })
    })
    const decisionEmits: string[] = []
    const unsubscribe = addStewardChangeListener((scope) => {
      if (scope === 'decision') {
        decisionEmits.push(scope)
      }
    })
    try {
      vi.setSystemTime(NOW + 11 * MINUTE)
      await runLookPassOnce(input)
      // One refusal inside the margin is still transient: nothing is said yet.
      expect(store.listProjectEvents('p1')).toEqual([])
      expect(decisionEmits).toEqual([])

      vi.setSystemTime(NOW + 21 * MINUTE)
      await runLookPassOnce(input)
      expect(store.listProjectEvents('p1')).toMatchObject([
        { kind: 'stalled', dedupeKey: 'look-stop-refused:stuck' }
      ])
      // On a stop that never concludes no note is ever written, so this card is the only trace of the
      // cause in the ledger — and it has to say that nothing was ever recorded.
      const [card] = store.listProjectEvents('p1')
      expect(card?.payload ?? '').toContain('"noCommandsAtReport":true')

      // The card is pushed to the view (which never polls); the dedupe keeps later passes silent.
      expect(decisionEmits).toHaveLength(1)

      await runLookPassOnce(input)
      expect(store.listProjectEvents('p1')).toHaveLength(1)
      expect(decisionEmits).toHaveLength(1)
      expect(store.getLookState('p1')?.failureStreak ?? 0).toBe(0)
    } finally {
      unsubscribe()
    }
  })

  it('never reports a settled or self-ended stop as stalled', async () => {
    const store = makeStore()
    project(store)
    run(store, 'killed-late', 'running')
    run(store, 'ended-late', 'running')
    const { input } = inputFor(store, {
      stopRun: async (runId) =>
        runId === 'killed-late'
          ? { stopped: true, ptyKilled: true }
          : { stopped: false, kind: 'already-ended' }
    })

    vi.setSystemTime(NOW + 21 * MINUTE)
    await runLookPassOnce(input)

    // The killed run settled (its note is the whole record); the self-ended run belongs to the
    // classifier — neither is a stall, so no card may be written for either.
    expect(store.listProjectEvents('p1').filter((event) => event.kind === 'stalled')).toEqual([])
    expect(store.getRun('killed-late')?.state).toBe('failed')
  })

  it('marks the note by its stop-time evidence when no command was ever recorded', async () => {
    const store = makeStore()
    project(store)
    run(store, 'dead-link', 'running')
    const { input } = inputFor(store)

    vi.setSystemTime(NOW + 11 * MINUTE)
    await runLookPassOnce(input)

    // Measured on the macOS test machine, 2026-12-19 to 12-21: three looks burned their whole cap
    // with zero command events, because the provider link was down. The streak counts either way;
    // what the record has to add is which of the two a person is looking at.
    const [note] = store.listProjectEvents('p1')
    expect(note).toMatchObject({ kind: 'note', dedupeKey: 'look-timeout:dead-link' })
    expect(JSON.parse(note?.payload ?? '{}')).toEqual({
      reason: 'look-timeout',
      runId: 'dead-link',
      text: expect.any(String),
      noCommandsAtStop: true
    })
    // The timeline reads `payload.text` and shows raw JSON without it, so an empty one is the same
    // hole as a missing one — asserted by shape, not by wording.
    expect((note?.payload ?? '').includes('"text":""')).toBe(false)
    expect(store.getRun('dead-link')?.state).toBe('failed')
  })

  it('leaves the marker off once the look has recorded a completed command', async () => {
    const store = makeStore()
    project(store)
    run(store, 'slow', 'running')
    store.appendEvent({ runId: 'slow', kind: 'command', payload: '{}', at: NOW + MINUTE })
    const { input } = inputFor(store)

    vi.setSystemTime(NOW + 11 * MINUTE)
    await runLookPassOnce(input)

    // A worker that got to work and overran its cap is a different problem and must not be reported
    // as one — and the marker is time-bound ("at stop"), so it can never claim the run did nothing.
    const [note] = store.listProjectEvents('p1')
    expect(note).toMatchObject({ kind: 'note' })
    expect(JSON.parse(note?.payload ?? '{}')).toEqual({
      reason: 'look-timeout',
      runId: 'slow',
      text: expect.any(String)
    })
  })

  it('counts a bypassed Bash as an answer, since it proves the model replied', async () => {
    const store = makeStore()
    project(store)
    run(store, 'bypassed', 'running')
    store.appendEvent({
      runId: 'bypassed',
      kind: 'evidence-bypass',
      payload: '{}',
      at: NOW + MINUTE
    })
    const { input } = inputFor(store)

    vi.setSystemTime(NOW + 11 * MINUTE)
    await runLookPassOnce(input)

    // The run loses its evidence claim over a bypass, but it was not a dead link: saying so would
    // send a person to the provider instead of to the permission or prompt problem that bit us
    // (measured 2026-12-14: a live link, a frozen worker, zero command events).
    const [note] = store.listProjectEvents('p1')
    expect(JSON.parse(note?.payload ?? '{}')).toEqual({
      reason: 'look-timeout',
      runId: 'bypassed',
      text: expect.any(String)
    })
  })

  it('writes different cap sentences for the dead-link and working shapes of the same overrun', async () => {
    const store = makeStore()
    project(store)
    run(store, 'dead', 'running')
    run(store, 'busy', 'running')
    store.appendEvent({ runId: 'busy', kind: 'command', payload: '{}', at: NOW + MINUTE })
    const { input } = inputFor(store)

    vi.setSystemTime(NOW + 11 * MINUTE)
    await runLookPassOnce(input)

    // The termination record is the line a person actually reads, and its wording must move with the
    // evidence: one sentence for each shape, never the same one for both. (Payloads carry `reason` +
    // `detail` only, so an equal payload means an equal sentence.)
    const terminatedOf = (runId: string): string =>
      store.listEvents(runId).find((event) => event.kind === 'watchdog-terminated')?.payload ?? ''
    expect(terminatedOf('dead')).not.toBe('')
    expect(terminatedOf('busy')).not.toBe('')
    expect(terminatedOf('dead')).not.toBe(terminatedOf('busy'))
    // Same fact, as a field: on a host where the run's own exit settles first there is no note at
    // all, and a reader that must count dead-link looks cannot be asked to parse a sentence.
    expect(terminatedOf('dead')).toContain('"noCommandsAtStop":true')
    expect(terminatedOf('busy')).not.toContain('"noCommandsAtStop"')
  })

  it('composes the look-timeout note with the stalled card when the host keeps answering alive', async () => {
    const store = makeStore()
    project(store)
    run(store, 'alive', 'running')
    const { input } = inputFor(store, {
      stopRun: async () => ({ stopped: true, ptyKilled: false, ptyStopVerdict: 'live' })
    })

    vi.setSystemTime(NOW + 21 * MINUTE)
    await runLookPassOnce(input)

    // The note explains the timeout (F1); the card asks a person, because nothing else will move it.
    expect(
      store
        .listProjectEvents('p1')
        .map((event) => event.kind)
        .sort()
    ).toEqual(['note', 'stalled'])
    expect(store.getRun('alive')?.state).toBe('running')
  })

  it('reports a stop whose exit never came once the margin passes, without a second kill', async () => {
    const store = makeStore()
    project(store)
    run(store, 'gone', 'running')
    const { input } = inputFor(store, {
      stopRun: async () => ({ stopped: true, ptyKilled: false, ptyStopVerdict: 'unverifiable' })
    })

    vi.setSystemTime(NOW + 11 * MINUTE)
    await runLookPassOnce(input)
    expect(
      store.listEvents('gone').filter((event) => event.kind === 'watchdog-terminated')
    ).toHaveLength(1)
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['note'])

    vi.setSystemTime(NOW + 21 * MINUTE)
    await runLookPassOnce(input)
    // The kept record makes every later pass skip the stop; the stall report must live in that skip.
    expect(
      store
        .listProjectEvents('p1')
        .map((event) => event.kind)
        .sort()
    ).toEqual(['note', 'stalled'])
    expect(
      store.listEvents('gone').filter((event) => event.kind === 'watchdog-terminated')
    ).toHaveLength(1)
    await runLookPassOnce(input)
    expect(store.listProjectEvents('p1')).toHaveLength(2)
  })

  it('announces the pause it writes, once per pause generation', async () => {
    const store = makeStore()
    project(store)
    store.noteLookRun('p1', NOW)
    const { input } = inputFor(store)
    const projectEmits: string[] = []
    const unsubscribe = addStewardChangeListener((scope, projectId) => {
      if (scope === 'project' && projectId === 'p1') {
        projectEmits.push(scope)
      }
    })
    try {
      for (let i = 0; i < 10; i++) {
        run(store, `failure:${i}`, 'failed')
        // Every real ending carries its settlement row; an unsettled one is deferred, not judged.
        outcome(store, `failure:${i}`, 'failed')
        await runLookPassOnce(input)
      }
      await runLookPassOnce(input)
      expect(store.getLookState('p1')).toMatchObject({ failureStreak: 10, pausedAt: NOW })
      // The view never polls: without this push the pause stays invisible to a person.
      expect(projectEmits).toHaveLength(1)
      // A later pass finds the same generation, writes no row, and pushes nothing.
      await runLookPassOnce(input)
      expect(projectEmits).toHaveLength(1)
    } finally {
      unsubscribe()
    }
  })

  it('waits for slow acceptance and then clears rather than latching a false failure', async () => {
    const store = makeStore()
    project(store)
    run(store, 'older', 'failed')
    outcome(store, 'older', 'failed')
    const { input } = inputFor(store)
    await runLookPassOnce(input)
    expect(store.getLookState('p1')?.failureStreak).toBe(1)
    run(store, 'slow')
    const decision = pending(store, 'slow')
    vi.setSystemTime(NOW + MINUTE)
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({
      failureStreak: 1,
      lastClassifiedRunId: 'older'
    })
    outcome(store, 'slow', 'evidence-passed', decision)
    await runLookPassOnce(input)
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({
      failureStreak: 0,
      lastClassifiedRunId: 'slow'
    })
  })

  it('defers a cap-killed look whose outcome row has not landed, without burning the latch', async () => {
    const store = makeStore()
    project(store)
    // The machine's shape (12-30 run `b875b4f6`): this pass stops the run at the awake cap and reads
    // it back as terminal in the same invocation, while its `evidence-passed` row only landed at
    // 00:31:00.408 (terminal 00:30:31.490). During that window there is no decision row *and* no
    // outcome row, so the pending-decision arm cannot see the settlement in flight.
    run(store, 'killed', 'failed')
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 1000)
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({ failureStreak: 0, lastClassifiedRunId: null })
    outcome(store, 'killed', 'evidence-passed')
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({
      failureStreak: 0,
      lastClassifiedRunId: 'killed'
    })
  })

  it('holds the age release until boot has finished re-judging, so a slept look is not counted on the stale row', async () => {
    const store = makeStore()
    project(store)
    // The sleep/crash shape: the machine went down right after the cap killed this look, so by the next
    // start the run is far past the stalled-claim age while its outcome row is still owed to boot's
    // re-judgement — which `router-runtime` fires as a promise the first pass does not await. Age alone
    // therefore means "not yet re-requested", not "settlement is dead".
    run(store, 'slept', 'failed')
    let reconciled = false
    const { input } = inputFor(store, { reconciled: () => reconciled })
    vi.setSystemTime(NOW + 40 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({ failureStreak: 0, lastClassifiedRunId: null })
    // Once boot has answered, an unsettled run is a real failure again: the queue never waits forever.
    reconciled = true
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({
      failureStreak: 1,
      lastClassifiedRunId: 'slept'
    })
  })

  it('counts a terminal look with no outcome row once it outlives the stalled-claim age', async () => {
    const store = makeStore()
    project(store)
    // The deferral must stay bounded: a run that never settles at all is still a failure, or a broken
    // settlement would keep the classifier from ever judging the queue's oldest run.
    run(store, 'ghost', 'failed')
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 10 * MINUTE + 1000)
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({
      failureStreak: 1,
      lastClassifiedRunId: 'ghost'
    })
  })

  it('counts a stalled acceptance once at ten minutes, never replays older classified runs', async () => {
    const store = makeStore()
    project(store)
    run(store, 'old', 'failed')
    run(store, 'stalled')
    pending(store, 'stalled')
    const { input } = inputFor(store)
    await runLookPassOnce(input)
    vi.setSystemTime(NOW + 10 * MINUTE)
    await runLookPassOnce(input)
    await runLookPassOnce(input)
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({
      failureStreak: 2,
      lastClassifiedRunId: 'stalled'
    })
  })

  it('caps a look by awake time since start even when it keeps writing events', async () => {
    const store = makeStore()
    project(store)
    run(store, 'timeout', 'running')
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 10 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getRun('timeout')?.state).toBe('running')
    vi.setSystemTime(NOW + 11 * MINUTE)
    store.appendEvent({ runId: 'timeout', kind: 'tool', payload: '{}', at: Date.now() })
    await runLookPassOnce(input)
    await runLookPassOnce(input)
    expect(store.getRun('timeout')?.state).toBe('failed')
    // The kill and the pass share the tick, so settlement has not landed here: the streak waits for
    // the outcome row instead of latching a verdict the acceptance call is about to overturn.
    expect(store.getLookState('p1')?.failureStreak).toBe(0)
    expect(store.listProjectEvents('p1')).toMatchObject([
      { kind: 'note', dedupeKey: 'look-timeout:timeout' }
    ])
    outcome(store, 'timeout', 'failed')
    await runLookPassOnce(input)
    expect(store.getLookState('p1')?.failureStreak).toBe(1)
  })

  it('leaves a slow look alone when the profile asks for a longer cap', async () => {
    const store = makeStore()
    project(store)
    run(store, 'patient', 'running')
    // This one is the slow host, not the dead link: it got as far as running a command, so the cap
    // sentence below is the working-look wording (the silent branch has its own tests above).
    store.appendEvent({ runId: 'patient', kind: 'command', payload: '{}', at: NOW + MINUTE })
    const { input } = inputFor(store, {
      settings: () => ({ enabled: true, awakeCapMinutes: 30 })
    })
    vi.setSystemTime(NOW + 15 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getRun('patient')?.state).toBe('running')
    vi.setSystemTime(NOW + 31 * MINUTE)
    await runLookPassOnce(input)
    await runLookPassOnce(input)
    expect(store.getRun('patient')?.state).toBe('failed')
    // The stop says which cap it enforced, so a person can tell a slow host from a stuck one.
    const stopped = store
      .listEvents('patient')
      .find((event) => event.kind === 'watchdog-terminated')
    expect(JSON.parse(stopped?.payload ?? '{}')).toMatchObject({
      reason: 'look-timeout',
      detail: 'the look was still running after 30 minutes awake'
    })
  })

  it('subtracts sleep and never turns a pending stop into a second kill', async () => {
    const store = makeStore()
    project(store)
    run(store, 'sleeper', 'running')
    vi.setSystemTime(NOW + 24 * 60 * MINUTE)
    const { input } = inputFor(store, { awakeSince: () => 9 * MINUTE })
    await runLookPassOnce(input)
    expect(store.getRun('sleeper')?.state).toBe('running')
    input.awakeSince = () => 11 * MINUTE
    let stopped = false
    input.stopRun = async () => {
      if (stopped) {
        throw new Error('duplicate stop')
      }
      stopped = true
      return { stopped: true, ptyKilled: false, ptyStopVerdict: 'unverifiable' }
    }
    await runLookPassOnce(input)
    await runLookPassOnce(input)
    expect(
      store.listEvents('sleeper').filter((event) => event.kind === 'watchdog-terminated')
    ).toHaveLength(1)
    expect(store.getRun('sleeper')?.state).toBe('running')
    expect(store.getLookState('p1')?.lastClassifiedRunId ?? null).toBeNull()
  })

  it('pauses after ten failures and records one note without changing the enabled setting', async () => {
    const store = makeStore()
    project(store)
    store.noteLookRun('p1', NOW)
    const { input, submitted } = inputFor(store)
    for (let i = 0; i < 10; i++) {
      run(store, `failure:${i}`, 'failed')
      // The machine always settles a run it ends (12-29/12-30 rows); a pass that never saw the row
      // defers instead of counting, so the fixture has to write it.
      outcome(store, `failure:${i}`, 'failed')
      await runLookPassOnce(input)
    }
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({ failureStreak: 10, pausedAt: NOW })
    expect(store.listProjectEvents('p1')).toMatchObject([
      {
        kind: 'note',
        dedupeKey: `look-paused:${NOW}`,
        payload: expect.stringContaining('"text":"')
      }
    ])
    expect(input.settings()?.enabled).toBe(true)
    expect(submitted).toEqual([])
  })

  it.each(['project', 'global'] as const)(
    'does not spend a slot during a %s pause',
    async (kind) => {
      const store = makeStore()
      project(store)
      if (kind === 'project') {
        store.setProjectAutoPauseUntil('p1', NOW + MINUTE, 'person')
      } else {
        store.setGlobalPauseUntil(new Date(2026, 11, 10).getTime(), NOW)
      }
      const { input, submitted } = inputFor(store)
      await runLookPassOnce(input)
      expect(submitted).toEqual([])
      expect(store.getLookState('p1')?.lastLookAt ?? null).toBeNull()
      if (kind === 'project') {
        store.setProjectAutoPauseUntil('p1', null, null)
      } else {
        store.setGlobalPauseUntil(null, NOW)
      }
      await runLookPassOnce(input)
      expect(submitted).toHaveLength(1)
    }
  )

  it('advances past an admission deferral without changing the failure streak', async () => {
    const store = makeStore()
    project(store)
    run(store, 'deferred')
    store.appendEvent({
      runId: 'deferred',
      kind: 'failed',
      payload: '{"reason":"admission-deferred"}',
      at: NOW
    })
    run(store, 'next', 'failed')
    outcome(store, 'next', 'failed')
    const { input } = inputFor(store)
    await runLookPassOnce(input)
    await runLookPassOnce(input)
    await runLookPassOnce(input)
    expect(store.getLookState('p1')).toMatchObject({
      failureStreak: 1,
      lastClassifiedRunId: 'next'
    })
  })

  it('expires suggestions even while scheduling is disabled', async () => {
    const store = makeStore()
    project(store)
    run(store, 'suggesting', 'running')
    store.suggestForRun({
      taskId: 'task:suggesting',
      runId: 'suggesting',
      title: 'fix build',
      why: 'build fails',
      ask: 'repair it',
      link: null,
      now: NOW - 4 * 24 * 60 * MINUTE
    })
    const { input } = inputFor(store, { settings: () => undefined })
    await runLookPassOnce(input)
    expect(store.listSuggestions('p1')).toEqual([])
  })

  it('waits out a dark wake, uses the live setting, and stops scheduling after disposal', async () => {
    const store = makeStore()
    project(store)
    let settled = false
    const { input, submitted } = inputFor(store, { settled: () => settled })
    const stop = startLookScan(input)
    try {
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(submitted).toEqual([])
      settled = true
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(submitted).toHaveLength(1)
    } finally {
      stop()
    }
    vi.setSystemTime(new Date(2026, 11, 10, 12))
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(submitted).toHaveLength(1)
  })

  it('waits out a pass that is still asking the host instead of starting a second one', async () => {
    const store = makeStore()
    project(store)
    run(store, 'sticky', 'running')
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    // Every pass reads the settings block first, so counting those reads counts passes that started —
    // independent of whether a second pass would have found anything left to stop (the pre-written
    // termination record makes a second pass skip the stop even when it runs).
    let passes = 0
    const { input } = inputFor(store, {
      settings: () => {
        passes += 1
        return { enabled: true }
      },
      stopRun: async () => {
        await held
        return { stopped: true, ptyKilled: false, ptyStopVerdict: 'live' }
      }
    })

    vi.setSystemTime(NOW + 11 * MINUTE)
    const stop = startLookScan(input)
    try {
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(passes).toBe(1)
      // A stop now waits on the host (§4.9), so ticks can overlap. A second pass in flight would ask
      // the same host to kill the same process again and push the day's slot behind itself.
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(passes).toBe(1)
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(passes).toBe(1)
      release()
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(passes).toBe(2)
    } finally {
      release()
      stop()
    }
  })
})

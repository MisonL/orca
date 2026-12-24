/**
 * The terminal-state compare-and-swap (M4 C-M4-22): one run is settled once.
 *
 * The writer and the exit observer both move runs to a terminal state, and they race by design — the
 * watchdog stops a process and the PTY exit lands while the watchdog is still writing. Without the
 * CAS both write a state, the second wins, and the run's history says two different things about how
 * it ended. Each case below is one way that race could go wrong.
 */
import { describe, expect, it } from 'vitest'
import { makeStore, NOW, seedRunningRun } from '../router/runner.test-support'

describe('finishRun CAS', () => {
  it('settles a run once: a second finish keeps the first state and writes only the event', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    const first = store.finishRun('r1', 'finished', NOW, {
      kind: 'finished',
      payload: '{}',
      at: NOW
    })
    const second = store.finishRun('r1', 'failed', NOW + 1, {
      kind: 'failed',
      payload: '{}',
      at: NOW + 1
    })
    // Mutation: drop `AND state IN (…)` from the UPDATE → the second call returns `{settled: true}`,
    // the run becomes `failed`, and both end events exist.
    expect(first).toEqual({ settled: true })
    expect(second).toEqual({ settled: false, reason: 'already-settled' })
    expect(store.getRun('r1')?.state).toBe('finished')
    expect(store.listEvents('r1').filter((e) => e.kind === 'failed')).toHaveLength(1)
  })

  it('still throws for a run the ledger does not hold', () => {
    const store = makeStore()
    // Mutation: return `not-found` here instead of throwing → a caller's typo in a run id is silent.
    expect(() => store.finishRun('nope', 'failed')).toThrow('steward ledger has no run nope')
  })

  it('stamps the run on the ledger cursor, so a remote reader sees the ending', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    const stamped = (): number => {
      const db = (
        store as unknown as { db: { prepare(sql: string): { get(id: string): unknown } } }
      ).db
      return Number(
        (
          db.prepare('SELECT updatedAt FROM steward_runs WHERE id = ?').get('r1') as {
            updatedAt: number
          }
        ).updatedAt
      )
    }
    const before = stamped()
    store.finishRun('r1', 'finished', NOW)
    // Mutation: stop stamping `updatedAt` in the terminal write → the run keeps the stamp it was
    // created with and a remote reader never sees its ending.
    expect(stamped()).toBeGreaterThan(before)
  })
})

describe('terminateRunForWatchdog', () => {
  it('writes the state, the event and the card in one transaction', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    const { result, cardId } = store.terminateRunForWatchdog({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW,
      reason: 'silent',
      detail: 'no event for two hours',
      settle: 'failed',
      card: {
        kind: 'interrupted',
        taskId: 't1',
        dedupeKey: 'watchdog:silent:r1',
        payload: '{}'
      }
    })
    // Mutation: write the card outside the transaction, or after the state → a crash between them
    // leaves a killed run with no card.
    expect(result).toEqual({ settled: true })
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listEvents('r1').at(-1)).toMatchObject({ kind: 'watchdog-terminated' })
    expect(store.getProjectEvent(cardId ?? 0)).toMatchObject({ kind: 'interrupted', runId: 'r1' })
  })

  it('answers already-settled for a run the exit observer closed first, and asks nobody', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    store.finishRun('r1', 'finished', NOW)
    const { result, cardId } = store.terminateRunForWatchdog({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW + 1,
      reason: 'silent',
      detail: 'lost the race',
      settle: 'failed',
      card: { kind: 'interrupted', taskId: 't1', dedupeKey: 'watchdog:silent:r1', payload: '{}' }
    })
    // Mutation: skip the CAS answer and believe the write landed (`settled: true`) → the caller treats
    // a run that ended on its own as the steward's own kill and moves on to the failure path.
    expect(result).toEqual({ settled: false, reason: 'already-settled' })
    expect(store.getRun('r1')?.state).toBe('finished')
    // A card asks a person to look at a kill that never happened, on a run whose own ending is its
    // story; the caller (a refused stop on an ended run) already says why nothing was written.
    expect(cardId).toBeNull()
    expect(store.listProjectEvents('p1')).toEqual([])
  })
})

describe('a person’s stop while a watchdog record exists', () => {
  it('stays needs-human: the person asked, the steward did not kill', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    // The exit observer of the killed process would otherwise settle `operator_close` as `finished`.
    // The watchdog asked first (an unverifiable kill), then a person pressed Stop on the same run.
    store.recordWatchdogTermination({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW,
      reason: 'silent',
      detail: 'asked, never confirmed'
    })
    store.terminateRunForWatchdog({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW + 1,
      reason: 'human-stop',
      detail: 'a person stopped it',
      settle: 'needs-human'
    })
    // Mutation: let the watchdog record force `failed` on a person's own stop → a stop a person made
    // reads as the steward's own verdict, which is a different ending in every card and report.
    expect(store.getRun('r1')?.state).toBe('needs-human')
  })

  it('the person’s own stop keeps needs-human, the path the stop action takes', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    // The watchdog asked for a stop the host could not confirm; while the record is still on, the
    // person's Stop action (`runner-human.ts` stopRun) calls `settleRunForHuman`.
    store.recordWatchdogTermination({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW,
      reason: 'silent',
      detail: 'asked, never confirmed'
    })
    expect(store.settleRunForHuman('r1', NOW + 2)).toEqual({ settled: true })
    // Mutation: route the person's stop through `finishRun` (or let any needs-human request skip the
    // correction) → a person's own stop reads as the steward's verdict.
    expect(store.getRun('r1')?.state).toBe('needs-human')
  })

  it('an automatic path asking for needs-human still settles failed over a watchdog record', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    store.recordWatchdogTermination({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW,
      reason: 'silent',
      detail: 'asked, never confirmed'
    })
    // Boot's "liveness unknown" and the recovery's "spawn failed" both come through `finishRun`.
    // Mutation: exempt every needs-human request → the run the steward killed is reported as a
    // question rather than a failure, and `retry-run` never retries it.
    expect(store.finishRun('r1', 'needs-human', NOW + 2)).toEqual({ settled: true })
    expect(store.getRun('r1')?.state).toBe('failed')
  })

  it('an exit that follows an unconfirmed kill settles failed, not finished', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    // The host could not say whether the process died, so the watchdog recorded the termination and
    // wrote no state. The process exits a moment later and the observer reads `operator_close`.
    store.recordWatchdogTermination({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW,
      reason: 'silent',
      detail: 'asked, never confirmed'
    })
    const result = store.finishRun('r1', 'finished', NOW + 5)
    // Mutation: read the record only in the watchdog's own write path → the observer settles `finished`
    // and the run the steward killed is reported as having completed.
    expect(result).toEqual({ settled: true })
    expect(store.getRun('r1')?.state).toBe('failed')
  })
})

/**
 * The stop's answer arrives **after** the record does (M5 §4.9, D-M5-12): the termination is written
 * before the host is asked, so the verdict the host gave has to be merged into that row in place. An
 * insert here would be a second record for one stop, and a rewrite of a row the store did not write
 * would be the ledger inventing a termination it never recorded.
 */
describe('annotateWatchdogTermination', () => {
  const terminated = (store: ReturnType<typeof makeStore>, runId = 'r1') =>
    store.listEvents(runId).filter((event) => event.kind === 'watchdog-terminated')
  const payloadOf = (store: ReturnType<typeof makeStore>, runId = 'r1') =>
    JSON.parse(terminated(store, runId).at(-1)?.payload ?? '{}')

  it('merges the answer into the record the stop already wrote, beside the caller’s facts', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    store.recordWatchdogTermination({
      run: { id: 'r1', projectId: 'p1' },
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      facts: { noCommandsAtStop: true }
    })
    store.annotateWatchdogTermination('r1', {
      ptyKilled: false,
      ptyStopVerdict: 'unverifiable',
      ptyStopReason: 'paneless-pty-stop:unverifiable'
    })
    // Mutation: overwrite the payload instead of merging → the reason the exit observer and every card
    // read is gone, and the caller's own fact with it.
    expect(payloadOf(store)).toEqual({
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      noCommandsAtStop: true,
      ptyKilled: false,
      ptyStopVerdict: 'unverifiable',
      ptyStopReason: 'paneless-pty-stop:unverifiable'
    })
    expect(terminated(store)).toHaveLength(1)
  })

  it('annotates the newest record when a run carries more than one', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    store.appendEvent({
      runId: 'r1',
      kind: 'watchdog-terminated',
      payload: '{"reason":"older"}',
      at: NOW
    })
    store.appendEvent({
      runId: 'r1',
      kind: 'watchdog-terminated',
      payload: '{"reason":"newer"}',
      at: NOW + 1
    })
    store.annotateWatchdogTermination('r1', { ptyKilled: true })
    // Readers take the last row (`watchdog-facts.ts` reads `events.at(-1)`), so that is the row the
    // evidence belongs to. Mutation: drop the ordered subquery → both rows change, and the older stop
    // is made to answer for a verdict it never gave.
    const [older, newer] = terminated(store)
    expect(JSON.parse(older?.payload ?? '{}')).toEqual({ reason: 'older' })
    expect(JSON.parse(newer?.payload ?? '{}')).toEqual({ reason: 'newer', ptyKilled: true })
  })

  it('writes nothing for a run the ledger holds no termination record for', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    // A stop that was refused, or one the host answered alive, takes its record back: annotating after
    // that must not file a termination that was explicitly withdrawn. Mutation: insert when absent → a
    // run nobody killed carries a watchdog's report of killing it.
    expect(() => store.annotateWatchdogTermination('r1', { ptyKilled: false })).not.toThrow()
    expect(terminated(store)).toEqual([])
  })

  it('leaves another run’s record alone', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    seedRunningRun(store, { runId: 'r2', taskId: 't1', lastEventAt: NOW - 1000 })
    store.recordWatchdogTermination({
      run: { id: 'r2', projectId: 'p1' },
      at: NOW,
      reason: 'no-progress',
      detail: 'another run'
    })
    store.annotateWatchdogTermination('r1', { ptyKilled: true })
    // Mutation: forget the runId in the WHERE clause → every open run's record answers for this stop.
    expect(payloadOf(store, 'r2')).toEqual({ reason: 'no-progress', detail: 'another run' })
    expect(terminated(store, 'r1')).toEqual([])
  })

  it('refuses to rewrite a payload that is not JSON', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    store.appendEvent({ runId: 'r1', kind: 'watchdog-terminated', payload: 'not-json', at: NOW })
    // A row the store cannot read is not this write's to repair: `json_patch` would raise over it, and
    // a raising watchdog write turns one corrupt row into a stopped pass. Mutation: drop the guard →
    // this call throws.
    expect(() => store.annotateWatchdogTermination('r1', { ptyKilled: true })).not.toThrow()
    expect(terminated(store)[0]?.payload).toBe('not-json')
  })

  // Review batch-97 P3 (both paths): `json_valid` admits JSON that is not an object, and merge-patch
  // replaces a scalar or array target **wholesale** — the record would lose the `reason` every reader
  // needs while looking like a successful annotation.
  it('refuses to replace a payload that is JSON but not an object', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    store.appendEvent({
      runId: 'r1',
      kind: 'watchdog-terminated',
      payload: '"a sentence"',
      at: NOW
    })
    store.appendEvent({ runId: 'r1', kind: 'watchdog-terminated', payload: '[1,2]', at: NOW + 1 })
    store.annotateWatchdogTermination('r1', { ptyKilled: true })
    // Mutation: keep only `json_valid` → the array row becomes `{"ptyKilled":true}` and its history is
    // gone, which is the failure this method exists not to cause.
    expect(terminated(store).map((event) => event.payload)).toEqual(['"a sentence"', '[1,2]'])
  })

  // The row this write must reach is the row `watchdog-facts.ts` reads: `listEvents` orders by
  // (`at`, `id`) descending and reverses, so insert order alone is not the reader's last row.
  it('annotates the row a reader takes as last when event time and insert order disagree', () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 1000 })
    store.appendEvent({
      runId: 'r1',
      kind: 'watchdog-terminated',
      payload: '{"reason":"latest-stamp"}',
      at: NOW
    })
    store.appendEvent({
      runId: 'r1',
      kind: 'watchdog-terminated',
      payload: '{"reason":"latest-insert"}',
      at: NOW - 60_000
    })
    store.annotateWatchdogTermination('r1', { ptyKilled: true })
    const payloadWith = (reason: string) =>
      JSON.parse(terminated(store).find((event) => event.payload.includes(reason))?.payload ?? '{}')
    // Mutation: order the subquery by `id DESC` → the older-stamped row (inserted last) is the one that
    // changes, and the evidence lands where no reader looks.
    expect(payloadWith('latest-stamp')).toEqual({ reason: 'latest-stamp', ptyKilled: true })
    expect(payloadWith('latest-insert')).toEqual({ reason: 'latest-insert' })
    expect(store.listEvents('r1').at(-1)?.payload).toContain('"ptyKilled":true')
  })
})

/**
 * The look's own stop path (M5 §4.5): the awake cap ends a look through the one settlement every
 * watchdog uses, with a reason of its own — the exit observer must read the kill back as the look's
 * timeout, not as a silence — and a note card instead of an interrupted one, or no card at all when
 * the caller says so.
 */
import { describe, expect, it } from 'vitest'
import { addStewardChangeListener } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import { makeStore, NOW } from '../router/runner.test-support'
import { watchdogOf } from './watchdog-facts'
import type { StopAdmission } from './stop-and-settle'
import { stopAndSettle } from './stop-and-settle'
import { watchdogCardKey } from './watchdog-scan'

/** A host that proved the process died: the only answer that lets a run be settled `failed`. */
const killed = (): Promise<StopAdmission> => Promise.resolve({ stopped: true, ptyKilled: true })

/** A host that proved the process is still alive: no state may be written, but the note still must be. */
const live = (): Promise<StopAdmission> =>
  Promise.resolve({ stopped: true, ptyKilled: false, ptyStopVerdict: 'live' })

/** A host that could not tell whether the process died: the exit owns the ending. */
const unverifiable = (): Promise<StopAdmission> =>
  Promise.resolve({ stopped: true, ptyKilled: false, ptyStopVerdict: 'unverifiable' })

/** The note the look pass hands the stop; the same shape `lookTimeoutNote` builds. */
function timeoutNote(): {
  kind: 'note'
  taskId: string
  dedupeKey: string
  payload: string
} {
  return {
    kind: 'note',
    taskId: 't1',
    dedupeKey: watchdogCardKey('look-timeout', 'r1'),
    payload: JSON.stringify({ reason: 'look-timeout', runId: 'r1' })
  }
}

/** A running run on a fresh project; `look` writes the task row with the look's source. */
function seedRunning(store: LedgerStore, input: { runId: string; look?: boolean }): void {
  store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
  store.createTask({
    id: 't1',
    projectId: 'p1',
    goal: 'g',
    acceptance: 'a',
    attemptCount: 1,
    ...(input.look === true ? { source: 'look-around' } : {})
  })
  store.startRun({
    id: input.runId,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/w',
    environmentId: '/w',
    ptyId: 'pty-1',
    worktreeId: 'w1'
  })
}

/** The settlement owes the router one question per killed run (M5 §4.11); the stubs below only
 *  have to say it was asked and hand back what a settled claim answers. */
const stubSubmit = async (): Promise<unknown> => ({
  handled: true,
  decisionId: 0,
  reason: 'submitted'
})

describe('the look-timeout stop (M5 §4.5)', () => {
  it("writes the caller's note card and a record the facts read back as look-timeout", async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]

    const outcome = await stopAndSettle({
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      cardKey: watchdogCardKey,
      card: {
        kind: 'note',
        dedupeKey: 'look-timeout:r1',
        payload: JSON.stringify({
          reason: 'look-timeout',
          detail: 'the look used its awake window'
        }),
        taskId: 't1'
      },
      stop: killed
    })

    expect(outcome.kind).toBe('settled-failed')
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['note'])
    // Mutation: fall back to `silent` for an unrecognised reason → the exit settles `failed` but the
    // facts claim the stall watchdog did it, and the look pass counts the wrong ending.
    expect(watchdogOf(store, 'r1')).toBe('look-timeout')
  })

  it('writes no card at all when the caller says null, and still records the termination', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]

    const outcome = await stopAndSettle({
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      cardKey: watchdogCardKey,
      card: null,
      stop: killed
    })

    expect(outcome.kind).toBe('settled-failed')
    expect(store.listProjectEvents('p1')).toEqual([])
    expect(store.listEvents('r1').map((event) => event.kind)).toContain('watchdog-terminated')
    expect(watchdogOf(store, 'r1')).toBe('look-timeout')
  })

  it('keeps the default interrupted card for a run stopped without an override', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1' })
    const run = store.listRuns()[0]

    const outcome = await stopAndSettle({
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'silent',
      detail: 'the run went quiet',
      cardKey: watchdogCardKey,
      stop: killed
    })

    expect(outcome.kind).toBe('settled-failed')
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['interrupted'])
    expect(watchdogOf(store, 'r1')).toBe('silent')
  })

  // Final review F1: the note only landed in the ptyKilled branch, so a host that kept answering
  // `live` left the look stalled in `running` forever — the in-flight run gates every later day and
  // no card ever reached a person.
  it("writes the caller's note when the host says the process is still alive, once across retries", async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]
    const input = {
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'look-timeout' as const,
      detail: 'the look used its awake window',
      cardKey: watchdogCardKey,
      card: timeoutNote(),
      stop: live
    }
    const decisionEmits: string[] = []
    const unsubscribe = addStewardChangeListener((scope) => {
      if (scope === 'decision') {
        decisionEmits.push(scope)
      }
    })

    try {
      const first = await stopAndSettle(input)
      // Every later pass asks the host again; the note's own dedupe key keeps it to one row.
      const second = await stopAndSettle(input)

      expect(first.kind).toBe('still-live')
      expect(second.kind).toBe('still-live')
      expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['note'])
      expect(store.getRun('r1')?.state).not.toBe('failed')
      // The note is pushed when — and only when — it is written: the view never polls.
      expect(decisionEmits).toHaveLength(1)
    } finally {
      unsubscribe()
    }
  })

  it("writes the caller's note when the host could not say whether the process died", async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]

    const outcome = await stopAndSettle({
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      cardKey: watchdogCardKey,
      card: timeoutNote(),
      stop: unverifiable
    })

    expect(outcome.kind).toBe('await-exit')
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['note'])
  })

  // Two passes (the silence watchdog and the look pass, or a stop joined onto one already in flight)
  // can reach the same run in the same minute: the termination record is one stop's record, not one
  // per caller, and the readers of it take existence or the last row — duplicates only muddy that.
  it('keeps one termination record when two passes ask to stop the same unverifiable run', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]
    const input = {
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'look-timeout' as const,
      detail: 'the look used its awake window',
      cardKey: watchdogCardKey,
      card: timeoutNote(),
      stop: unverifiable
    }

    const [first, second] = await Promise.all([stopAndSettle(input), stopAndSettle(input)])

    expect(first).toEqual({ kind: 'await-exit' })
    expect(second).toEqual({ kind: 'await-exit' })
    expect(
      store.listEvents('r1').filter((event) => event.kind === 'watchdog-terminated')
    ).toHaveLength(1)
  })

  // The branch being restructured around F1 keeps its own default: a non-look run that is still alive
  // asks a person through the stop-unconfirmed card.
  it('keeps the default stop-unconfirmed card for a non-look run that is still alive', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1' })
    const run = store.listRuns()[0]

    const outcome = await stopAndSettle({
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'silent',
      detail: 'the run went quiet',
      cardKey: watchdogCardKey,
      stop: live
    })

    expect(outcome).toEqual({ kind: 'still-live', card: 'stop-unconfirmed' })
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['interrupted'])
  })
})

/**
 * What the host said about the process has to reach the ledger, not only the console (M5 §4.9,
 * D-M5-12): each of the settlement's three answers writes its evidence in the one place that survives
 * its own branch — the record it settles with, the record it leaves behind, the card it asks with.
 */
describe('the stop evidence the settlement writes (M5 §4.9)', () => {
  const terminatedPayload = (store: LedgerStore, runId = 'r1') =>
    JSON.parse(
      store.listEvents(runId).find((event) => event.kind === 'watchdog-terminated')?.payload ?? '{}'
    )
  const projectPayload = (store: LedgerStore, kind: string) => {
    const event = store.listProjectEvents('p1').find((row) => row.kind === kind)
    return event === undefined ? undefined : JSON.parse(event.payload)
  }

  it('writes what the host proved into the record a proven kill settles', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]

    await stopAndSettle({
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      facts: { noCommandsAtStop: true },
      cardKey: watchdogCardKey,
      card: timeoutNote(),
      stop: () =>
        Promise.resolve({
          stopped: true,
          ptyKilled: true,
          ptyStopReason: 'paneless-pty-stop:killed'
        } satisfies StopAdmission)
    })

    // Mutation: `admissionOf` dropping the sentence, or the settlement not merging it in → the record
    // cannot be told apart from one the exit settled, which is the whole point of the field.
    expect(terminatedPayload(store)).toEqual({
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      noCommandsAtStop: true,
      ptyKilled: true,
      ptyStopReason: 'paneless-pty-stop:killed'
    })
    expect(watchdogOf(store, 'r1')).toBe('look-timeout')
  })

  it('annotates the record it left behind with an answer that proved nothing', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]

    const outcome = await stopAndSettle({
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      cardKey: watchdogCardKey,
      card: timeoutNote(),
      stop: () =>
        Promise.resolve({
          stopped: true,
          ptyKilled: false,
          ptyStopVerdict: 'unverifiable',
          ptyStopReason: 'its SSH provider is no longer registered'
        } satisfies StopAdmission)
    })

    expect(outcome).toEqual({ kind: 'await-exit' })
    expect(store.getRun('r1')?.state).toBe('running')
    // The record was written before the host was asked, so this is a merge into that row: one stop, one
    // record, now saying what the stop's answer was.
    expect(
      store.listEvents('r1').filter((event) => event.kind === 'watchdog-terminated')
    ).toHaveLength(1)
    expect(terminatedPayload(store)).toEqual({
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      ptyKilled: false,
      ptyStopVerdict: 'unverifiable',
      ptyStopReason: 'its SSH provider is no longer registered'
    })
  })

  it('names the verdict on the card that asks a person, since a live stop keeps no record', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1' })
    const run = store.listRuns()[0]

    await stopAndSettle({
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'silent',
      detail: 'the run went quiet',
      cardKey: watchdogCardKey,
      stop: () =>
        Promise.resolve({
          stopped: true,
          ptyKilled: false,
          ptyStopVerdict: 'live',
          ptyStopReason: 'the daemon still lists it'
        } satisfies StopAdmission)
    })

    expect(store.listEvents('r1').filter((event) => event.kind === 'watchdog-terminated')).toEqual(
      []
    )
    // Mutation: write only the sentence → a reader that must name a live stop is left parsing prose,
    // which is what §4.9's known distortion cannot afford.
    expect(projectPayload(store, 'interrupted')).toMatchObject({
      reason: 'silent',
      runId: 'r1',
      ptyKilled: false,
      ptyStopVerdict: 'live',
      ptyStopReason: 'the daemon still lists it'
    })
  })

  it('leaves the note a look built exactly as that pass built it', async () => {
    const store = makeStore()
    seedRunning(store, { runId: 'r1', look: true })
    const run = store.listRuns()[0]
    const note = timeoutNote()

    await stopAndSettle({
      reask: stubSubmit,
      store,
      run,
      at: NOW,
      reason: 'look-timeout',
      detail: 'the look used its awake window',
      cardKey: watchdogCardKey,
      card: note,
      stop: () =>
        Promise.resolve({
          stopped: true,
          ptyKilled: false,
          ptyStopVerdict: 'unverifiable',
          ptyStopReason: 'paneless-pty-stop:unverifiable'
        } satisfies StopAdmission)
    })

    // The note's payload belongs to the look pass (`look-stall.ts` builds it, `look-pass.test.ts` pins
    // it byte for byte). Evidence lands on the record; merging it into somebody else's card is how two
    // writers end up owning one row.
    expect(store.listProjectEvents('p1').at(-1)?.payload).toBe(note.payload)
  })
})

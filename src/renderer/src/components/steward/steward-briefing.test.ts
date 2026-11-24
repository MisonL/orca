/**
 * The briefing's pure rule (§9): what counts as "since you last looked", and when there is nothing
 * to say at all.
 *
 * Two properties carry the spec:
 *  - the anchor is `lastSeenStewardAt`, written when the person leaves the view; `0` means "never
 *    looked", which must not be dressed up as history;
 *  - health is silence (§6.5 / §7.4) — an empty briefing is `null`, never a card saying everything
 *    is fine.
 */
import { describe, expect, it } from 'vitest'
import type {
  StewardProjectEventKind,
  StewardRunState
} from '../../../../shared/steward-view-types'
import {
  buildBriefing,
  type StewardBriefingRun,
  type StewardBriefingSubject
} from './steward-briefing'

const LAST_SEEN = 1_000

function run(overrides: Partial<StewardBriefingRun> = {}): StewardBriefingRun {
  return {
    state: 'finished',
    handled: false,
    startedAt: 10,
    endedAt: 20,
    updatedAt: 20,
    ...overrides
  }
}

function event(at: number, kind: StewardProjectEventKind = 'note', handled = false) {
  return { kind, handled, at }
}

/**
 * The display window plus the uncapped pending read. The two are separate inputs on purpose: what
 * *happened* is windowed, what is still *waiting* is not, and a window that has moved past an old
 * decision must not make the briefing go quiet about it.
 */
function subject(
  window: {
    runs: readonly StewardBriefingRun[]
    projectEvents: StewardBriefingSubject['projectEvents']
    unpricedEndedRuns?: number
    budgetBasis?: StewardBriefingSubject['budgetBasis']
  },
  pending: {
    pendingRuns?: readonly StewardBriefingRun[]
    pendingProjectEvents?: StewardBriefingSubject['pendingProjectEvents']
  } = {}
): StewardBriefingSubject {
  return {
    runs: window.runs,
    projectEvents: window.projectEvents,
    pendingRuns: pending.pendingRuns ?? [],
    pendingProjectEvents: pending.pendingProjectEvents ?? {},
    unpricedEndedRuns: window.unpricedEndedRuns ?? 0,
    budgetBasis: window.budgetBasis ?? null
  }
}

describe('buildBriefing', () => {
  it('says what the ledger holds now when it has never been seen', () => {
    const waitingRun = run({ state: 'needs-human', startedAt: 50, endedAt: 60, updatedAt: 60 })
    const waitingEvent = event(70, 'launch-failed')
    const briefing = buildBriefing(
      subject(
        {
          runs: [
            run({ state: 'finished', startedAt: 10, endedAt: 20 }),
            run({ state: 'failed', startedAt: 30, endedAt: 40 }),
            waitingRun
          ],
          projectEvents: { p1: [waitingEvent] }
        },
        { pendingRuns: [waitingRun], pendingProjectEvents: { p1: [waitingEvent] } }
      ),
      0
    )

    expect(briefing).toEqual({
      firstVisit: true,
      sessionsStarted: 3,
      sessionsEnded: 3,
      launchesFailed: 1,
      decisionsAppeared: 2,
      waitingDecisions: 2,
      unpricedEndedRuns: 0,
      budgetBasis: null
    })
  })

  it('returns null for a first visit to an empty ledger', () => {
    expect(buildBriefing(subject({ runs: [], projectEvents: {} }), 0)).toBeNull()
  })

  it('counts only what happened after the anchor, not the whole ledger', () => {
    const waitingRun = run({
      state: 'needs-human',
      startedAt: 1_400,
      endedAt: 1_500,
      updatedAt: 1_500
    })
    const waitingEvent = event(1_100, 'launch-failed')
    const briefing = buildBriefing(
      subject(
        {
          runs: [
            // Both anchors before the visit: nothing to report about this session.
            run({ state: 'finished', startedAt: 10, endedAt: 20 }),
            // Started before, ended after: it ended while the person was away.
            run({ state: 'finished', startedAt: 900, endedAt: 1_100 }),
            // Started and ended after the visit.
            run({ state: 'failed', startedAt: 1_200, endedAt: 1_300 }),
            // Waiting, and touched after the visit.
            waitingRun
          ],
          projectEvents: {
            p1: [
              event(900, 'launch-failed'),
              waitingEvent,
              // Not a decision: notes and permission changes are context, not something to answer.
              event(1_200, 'note'),
              event(1_250, 'permission-changed')
            ]
          }
        },
        {
          // The 900 failure is still unanswered, so it still waits even though it is not news.
          pendingRuns: [waitingRun],
          pendingProjectEvents: { p1: [event(900, 'launch-failed'), waitingEvent] }
        }
      ),
      LAST_SEEN
    )

    expect(briefing).toEqual({
      firstVisit: false,
      sessionsStarted: 2,
      sessionsEnded: 3,
      launchesFailed: 1,
      decisionsAppeared: 2,
      // The failed launch recorded before the visit is still unanswered, so it still waits.
      waitingDecisions: 3,
      unpricedEndedRuns: 0,
      budgetBasis: null
    })
  })

  it('returns null when nothing happened and nothing waits', () => {
    expect(
      buildBriefing(
        subject({
          runs: [run({ state: 'finished', startedAt: 10, endedAt: 20 })],
          projectEvents: { p1: [event(900, 'note')] }
        }),
        LAST_SEEN
      )
    ).toBeNull()
  })

  it('still speaks when an old decision waits, even with nothing new', () => {
    const waiting = run({ state: 'needs-human', startedAt: 10, endedAt: 20, updatedAt: 20 })
    const briefing = buildBriefing(
      subject({ runs: [waiting], projectEvents: {} }, { pendingRuns: [waiting] }),
      LAST_SEEN
    )

    expect(briefing).toEqual({
      firstVisit: false,
      sessionsStarted: 0,
      sessionsEnded: 0,
      launchesFailed: 0,
      decisionsAppeared: 0,
      waitingDecisions: 1,
      unpricedEndedRuns: 0,
      budgetBasis: null
    })
  })

  it('does not count an answered decision as waiting or as new', () => {
    const answeredRun = run({
      state: 'needs-human' as StewardRunState,
      handled: true,
      startedAt: 10,
      endedAt: 20,
      updatedAt: 1_500
    })
    const answeredEvent = event(1_400, 'launch-failed', true)
    const briefing = buildBriefing(
      subject(
        {
          runs: [answeredRun],
          projectEvents: { p1: [answeredEvent] }
        },
        // Answered rows are not pending, so the pending read does not carry them either.
        { pendingRuns: [], pendingProjectEvents: { p1: [] } }
      ),
      LAST_SEEN
    )

    // The answered decision is neither new nor waiting; the failure itself still happened.
    expect(briefing).toEqual({
      firstVisit: false,
      sessionsStarted: 0,
      sessionsEnded: 0,
      launchesFailed: 1,
      decisionsAppeared: 0,
      waitingDecisions: 0,
      unpricedEndedRuns: 0,
      budgetBasis: null
    })
  })

  it('treats a running session as started, not ended', () => {
    const briefing = buildBriefing(
      subject({
        runs: [run({ state: 'running', startedAt: 1_100, endedAt: null, updatedAt: 1_100 })],
        projectEvents: {}
      }),
      LAST_SEEN
    )

    expect(briefing).toEqual({
      firstVisit: false,
      sessionsStarted: 1,
      sessionsEnded: 0,
      launchesFailed: 0,
      decisionsAppeared: 0,
      waitingDecisions: 0,
      unpricedEndedRuns: 0,
      budgetBasis: null
    })
  })

  it('still speaks about a decision the display window has moved past', () => {
    // `needs-human` is terminal and never deleted, so the window is eventually not where it lives.
    // Reading "still waiting" from the window would return `null` here — a silent, false all-clear.
    const oldRun = run({ state: 'needs-human', startedAt: 10, endedAt: 20, updatedAt: 20 })
    const oldEvent = event(30, 'launch-failed')

    const briefing = buildBriefing(
      subject(
        { runs: [], projectEvents: {} },
        { pendingRuns: [oldRun], pendingProjectEvents: { p1: [oldEvent] } }
      ),
      LAST_SEEN
    )

    expect(briefing).toEqual({
      firstVisit: false,
      sessionsStarted: 0,
      sessionsEnded: 0,
      launchesFailed: 0,
      decisionsAppeared: 0,
      waitingDecisions: 2,
      unpricedEndedRuns: 0,
      budgetBasis: null
    })
  })

  it('carries the unpriced count without letting it break silence (M4 §9)', () => {
    // Mutation: count it as something to narrate → an unpriced ledger with nothing else would
    // speak on every visit, which is the “all clear” card the silence rule forbids.
    expect(
      buildBriefing(subject({ runs: [], projectEvents: {}, unpricedEndedRuns: 2 }), LAST_SEEN)
    ).toBeNull()

    const shown = buildBriefing(
      subject({
        runs: [run({ startedAt: LAST_SEEN + 1, endedAt: LAST_SEEN + 2 })],
        projectEvents: {},
        unpricedEndedRuns: 2
      }),
      LAST_SEEN
    )
    expect(shown?.unpricedEndedRuns).toBe(2)
  })

  it('carries the recorded basis through, and claims none when nobody recorded one (M4 §9)', () => {
    const shown = buildBriefing(
      subject({
        runs: [run({ startedAt: LAST_SEEN + 1, endedAt: LAST_SEEN + 2 })],
        projectEvents: {},
        budgetBasis: 'run-count'
      }),
      LAST_SEEN
    )
    // Mutation: hard-code 'session' in the briefing → an orcad-hosted ledger tells a person dollars
    // are being counted when the host can only count runs.
    expect(shown?.budgetBasis).toBe('run-count')
    const unrecorded = buildBriefing(
      subject({
        runs: [run({ startedAt: LAST_SEEN + 1, endedAt: LAST_SEEN + 2 })],
        projectEvents: {}
      }),
      LAST_SEEN
    )
    expect(unrecorded?.budgetBasis).toBeNull()
  })
})

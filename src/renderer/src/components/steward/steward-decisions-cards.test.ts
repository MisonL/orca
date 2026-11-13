/**
 * The五类 rule (design §2.4): six project-event kinds map onto five visible categories, by a written
 * table and nothing else — `interrupted` and `router-error` share "failure, needs handling" but word
 * and act differently, `budget-stop` only says what happens next, and `admission-deferred` never
 * reaches a card. `launch-failed` keeps M2's card untouched.
 *
 * 接班会's log (design §6.1 / R11-9) is pinned here too: only `dispatch` / `accept` / `escalate` /
 * `retry` judgements that were applied, since the visit anchor, at most fifty rows, everything else
 * folded into one count line. Retry and escalate rows say which one they were by their reason.
 */
import { describe, expect, it } from 'vitest'
import type { StewardDecisionView } from '../../../../shared/steward-view-types'
import {
  cardActions,
  cardSpecOf,
  cardTitle,
  decisionIdOf,
  minutesAgo,
  summarizeDecisions
} from './steward-decisions-cards'

function decision(overrides: Partial<StewardDecisionView> = {}): StewardDecisionView {
  return {
    id: 1,
    at: 100,
    projectId: 'project-1',
    taskId: null,
    runId: null,
    triggerId: 'trigger-1',
    stage: 'applied',
    rule: 'wait',
    verdict: { kind: 'wait', reason: '' },
    input: { message: '', runIds: [], taskIds: [] },
    produced: null,
    ruleVersion: 1,
    snapshotDigest: 'a'.repeat(64),
    ...overrides
  }
}

describe('cardSpecOf', () => {
  it('words each of the six kinds with the table’s own title', () => {
    expect(cardSpecOf('decision-pending')).toMatchObject({
      category: 'decision',
      title: 'Needs your call'
    })
    expect(cardSpecOf('evidence-passed')).toMatchObject({
      category: 'evidence',
      title: 'Evidence passed, ready for you'
    })
    expect(cardSpecOf('router-error')).toMatchObject({
      category: 'failure',
      title: 'This round failed and needs handling'
    })
    expect(cardSpecOf('interrupted')).toMatchObject({
      category: 'failure',
      title: 'Process state unknown (it may still be running)'
    })
    expect(cardSpecOf('budget-stop')).toMatchObject({
      category: 'budget',
      title: 'Today’s budget is used up',
      note: 'No new tasks today; dispatch resumes tomorrow at 00:00'
    })
    expect(cardSpecOf('stalled')).toMatchObject({
      category: 'stalled',
      title: 'No progress for 2 hours'
    })
  })

  it('puts both failures in one category and still tells them apart', () => {
    const plain = cardSpecOf('router-error')
    const interrupted = cardSpecOf('interrupted')
    expect(plain?.category).toBe(interrupted?.category)
    expect(plain?.title).not.toBe(interrupted?.title)
    expect(plain?.actions).not.toEqual(interrupted?.actions)
  })

  it('keeps M2’s wording and single action for a failed launch', () => {
    expect(cardSpecOf('launch-failed')).toMatchObject({
      category: 'legacy',
      title: 'Launch failed',
      actions: ['mark-handled']
    })
  })

  it('makes no card at all for the silent kinds', () => {
    expect(cardSpecOf('admission-deferred')).toBeNull()
    expect(cardSpecOf('note')).toBeNull()
    expect(cardSpecOf('permission-changed')).toBeNull()
  })

  it('can word just the title, and says so when there is no card', () => {
    expect(cardTitle('budget-stop')).toBe('Today’s budget is used up')
    expect(cardTitle('admission-deferred')).toBeNull()
  })
})

describe('cardActions', () => {
  function actions(kind: Parameters<typeof cardActions>[0]['kind']) {
    return cardActions({ kind, eventId: 7 })
  }

  it('offers approve-once and reject on a pending decision', () => {
    expect(actions('decision-pending')).toEqual([
      { action: 'approve-dispatch-once', label: 'Approve this one dispatch', targetId: 'event:7' },
      { action: 'reject-dispatch', label: 'Reject', targetId: 'event:7' }
    ])
  })

  it('offers accept and redo-with-feedback on passed evidence', () => {
    expect(
      actions('evidence-passed').map((entry) => [entry.action, entry.label, entry.targetId])
    ).toEqual([
      ['accept-output', 'Accept the output', 'event:7'],
      ['redo-output', 'Redo with feedback', 'event:7']
    ])
    expect(actions('evidence-passed')[1]?.takesFeedback).toBe(true)
  })

  it('offers handle, retry and give-up on a plain failure', () => {
    expect(actions('router-error').map((entry) => [entry.action, entry.label])).toEqual([
      ['acknowledge', 'Mark as handled'],
      ['retry-once', 'Retry once'],
      ['reject-dispatch', 'Give up']
    ])
  })

  it('offers handle, retry and stop on an interrupted run, never give-up', () => {
    expect(actions('interrupted').map((entry) => [entry.action, entry.label])).toEqual([
      ['acknowledge', 'Mark as handled'],
      ['retry-once', 'Retry once'],
      ['stop-run', 'Stop']
    ])
  })

  it('offers nothing on exhausted budget, and handle/stop on a stall', () => {
    expect(actions('budget-stop')).toEqual([])
    expect(actions('stalled').map((entry) => entry.action)).toEqual(['acknowledge', 'stop-run'])
  })

  it('keeps M2’s card for a failed launch: mark as handled, routed to setDecisionHandled', () => {
    expect(actions('launch-failed')).toEqual([
      { action: 'mark-handled', label: 'Mark as handled', targetId: 'event:7' }
    ])
  })

  it('makes no actions for a kind that has no card', () => {
    expect(actions('admission-deferred')).toEqual([])
  })
})

describe('summarizeDecisions', () => {
  it('folds three waits into one count and lists only the four narrated kinds', () => {
    const log = summarizeDecisions(
      [
        decision({
          id: 1,
          at: 100,
          verdict: { kind: 'dispatch', reason: 'a task was due' }
        }),
        decision({ id: 2, at: 200, verdict: { kind: 'wait', reason: '' } }),
        decision({ id: 3, at: 300, verdict: { kind: 'budget', reason: 'the budget is spent' } }),
        decision({ id: 4, at: 400, verdict: { kind: 'wait', reason: '' } }),
        decision({ id: 5, at: 500, verdict: { kind: 'defer', reason: 'queued' } }),
        decision({ id: 6, at: 600, verdict: { kind: 'wait', reason: '' } }),
        decision({ id: 7, at: 700, verdict: { kind: 'accept', reason: 'the evidence passed' } }),
        decision({ id: 8, at: 800, verdict: { kind: 'escalate', reason: 'no criteria' } }),
        decision({ id: 9, at: 900, verdict: { kind: 'retry', reason: 'retrying' } })
      ],
      0
    )

    expect(log.rows.map((row) => row.kind)).toEqual(['retry', 'escalate', 'accept', 'dispatch'])
    // Newest first, like every other list in the view.
    expect(log.rows.map((row) => row.id)).toEqual([9, 8, 7, 1])
    expect(log.folded).toEqual({ waits: 3, budget: 1, defer: 1 })
    expect(log.truncated).toBe(false)
  })

  it('counts only applied decisions and rows since the visit anchor, at most fifty', () => {
    const decisions = [
      ...Array.from({ length: 60 }, (_value, index) =>
        decision({
          id: index + 1,
          at: 1_000 + index,
          verdict: { kind: 'dispatch', reason: 'due' }
        })
      ),
      decision({ id: 100, at: 2_000, stage: 'pending', verdict: { kind: 'dispatch', reason: 'x' } })
    ]

    const log = summarizeDecisions(decisions, 0)
    expect(log.rows).toHaveLength(50)
    expect(log.rows[0]?.id).toBe(60)
    expect(log.truncated).toBe(true)
    // The `pending` claim at 2_000 is not narrated; it has not happened yet.
    expect(log.rows.every((row) => row.id !== 100)).toBe(true)

    // A first visit is the whole ledger; a return starts strictly after the anchor.
    const afterAnchor = summarizeDecisions(decisions, 1_050).rows
    expect(afterAnchor).toHaveLength(9)
    expect(afterAnchor.slice(0, 2).map((row) => row.id)).toEqual([60, 59])
    expect(summarizeDecisions(decisions, 1_060).rows).toEqual([])
  })

  it('tells a vetoed rule apart in the row wording', () => {
    const log = summarizeDecisions(
      [
        decision({
          id: 1,
          at: 100,
          verdict: { kind: 'retry', reason: 'the run failed and has attempts left' }
        }),
        decision({
          id: 2,
          at: 200,
          verdict: {
            kind: 'escalate',
            reason: 'a person vetoed the dispatch-task rule for task t1'
          }
        })
      ],
      0
    )
    expect(log.rows.map((row) => [row.kind, row.vetoed, row.headline])).toEqual([
      ['escalate', true, 'You vetoed an automatic rule, so it is yours to decide'],
      ['retry', false, 'Will retry once']
    ])
  })

  it('names the newest decision so the view can say how long ago it judged', () => {
    const log = summarizeDecisions(
      [decision({ id: 1, at: 400 }), decision({ id: 2, at: 900 }), decision({ id: 3, at: 700 })],
      0
    )
    expect(log.latestAt).toBe(900)
    expect(summarizeDecisions([], 0).latestAt).toBeNull()
  })

  it('folds one wait into a singular count, still listing no row', () => {
    const log = summarizeDecisions([decision({ verdict: { kind: 'wait', reason: '' } })], 0)
    expect(log.rows).toEqual([])
    expect(log.folded).toEqual({ waits: 1, budget: 0, defer: 0 })
  })
})

describe('decisionIdOf', () => {
  it('finds the decision that wrote a card through its escalation record', () => {
    expect(
      decisionIdOf(7, [
        decision({ id: 3 }),
        decision({
          id: 12,
          produced: { escalation: { projectEventId: 7, kind: 'decision-pending' } }
        })
      ])
    ).toBe(12)
  })

  it('prefers an open claim over a settled one for the same card', () => {
    expect(
      decisionIdOf(7, [
        decision({
          id: 1,
          stage: 'applied',
          produced: { escalation: { projectEventId: 7, kind: 'decision-pending' } }
        }),
        decision({
          id: 2,
          stage: 'pending',
          produced: { escalation: { projectEventId: 7, kind: 'decision-pending' } }
        })
      ])
    ).toBe(2)
  })

  it('answers undefined when no decision names the card', () => {
    expect(decisionIdOf(7, [])).toBeUndefined()
    expect(
      decisionIdOf(7, [
        decision({ produced: { escalation: { projectEventId: 8, kind: 'decision-pending' } } })
      ])
    ).toBeUndefined()
  })
})

describe('minutesAgo', () => {
  it('rounds down and never counts a future stamp as time passing', () => {
    expect(minutesAgo(100, 5 * 60_000 + 59_999 + 100)).toBe(5)
    expect(minutesAgo(200, 100)).toBe(0)
    expect(minutesAgo(null, 10_000_000)).toBeNull()
  })
})

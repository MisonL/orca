/**
 * The five-category rule (design §2.4): six project-event kinds map onto five visible categories, by a written
 * table and nothing else — `interrupted` and `router-error` share "failure, needs handling" but word
 * and act differently, `budget-stop` only says what happens next and can be acknowledged (the
 * 2026-11-13 controller ruling), and `admission-deferred` never reaches a card. `launch-failed` keeps M2's card untouched.
 *
 * 接班会's log (design §6.1 / R11-9) is pinned here too: only `dispatch` / `accept` / `escalate` /
 * `retry` judgements that were applied, since the visit anchor, at most fifty rows, everything else
 * folded into one count line. Retry and escalate rows say which one they were by their reason.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { i18n } from '@/i18n/i18n'
import { toDecisionView, VETO_PREFIX } from '../../../../shared/steward-decision-view'
import type { StewardDecision } from '../../../../shared/steward-m3-types'
import type { StewardDecisionView } from '../../../../shared/steward-view-types'
import { cardActions, cardSpecOf, cardTitle, decisionIdOf } from './steward-decisions-cards'
import { minutesAgo, summarizeDecisions } from './steward-decisions-log'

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
    vetoed: false,
    escalated: false,
    input: { message: '', runIds: [], taskIds: [] },
    produced: null,
    ruleVersion: 1,
    snapshotDigest: 'a'.repeat(64),
    ...overrides
  }
}

/** A ledger decision, as the router writes one — the input `toDecisionView` masks. */
function record(overrides: Partial<StewardDecision> = {}): StewardDecision {
  return {
    id: 2,
    at: 200,
    projectId: 'project-1',
    taskId: 'task-1',
    runId: null,
    triggerId: 'trigger-1',
    stage: 'applied',
    rule: 'escalate-ambiguous',
    verdict: { kind: 'escalate', reason: `${VETO_PREFIX}dispatch-task rule for task t1` },
    input: { message: '', runIds: [], taskIds: [] },
    produced: null,
    snapshotJson: '{}',
    snapshotDigest: 'a'.repeat(64),
    ruleVersion: 1,
    triggerJson: null,
    draftJson: null,
    draftDigest: null,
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
    return cardActions({ kind, eventId: 7, hasRun: true })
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

  it('never offers retry on a card that names no run', () => {
    // nit 4: the router refuses a retry without its run ("cannot find the run of card"), so a
    // project-level failure card offers only what it can honour.
    const noRun = (kind: 'router-error' | 'interrupted') =>
      cardActions({ kind, eventId: 7, hasRun: false }).map((entry) => entry.action)
    expect(noRun('router-error')).toEqual(['acknowledge', 'reject-dispatch'])
    expect(noRun('interrupted')).toEqual(['acknowledge', 'stop-run'])
    // A card with its run keeps the retry, and so does a caller that says nothing about it.
    expect(
      cardActions({ kind: 'router-error', eventId: 7, hasRun: true }).map((entry) => entry.action)
    ).toEqual(['acknowledge', 'retry-once', 'reject-dispatch'])
    expect(actions('interrupted').map((entry) => entry.action)).toContain('retry-once')
  })

  it('offers acknowledge on an exhausted budget, and handle/stop-with-its-own-words on a stall', () => {
    // The budget card is the only place the stop surfaces; without an acknowledge it would sit in
    // the queue for ever (review 11A S6).
    expect(actions('budget-stop')).toEqual([
      { action: 'acknowledge', label: 'Mark as handled', targetId: 'event:7' }
    ])
    expect(actions('stalled').map((entry) => [entry.action, entry.label])).toEqual([
      ['acknowledge', 'Mark as handled'],
      ['stop-run', 'Ask it to stop']
    ])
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
    // `evaluate.ts` is the one producer of the veto prefix, and it always records `escalate` — so the
    // pair under test is two escalations, not a retry (review 11A re-review N-2).
    const log = summarizeDecisions(
      [
        decision({
          id: 1,
          at: 100,
          vetoed: false,
          verdict: { kind: 'escalate', reason: 'the run ended without a report' }
        }),
        decision({
          id: 2,
          at: 200,
          vetoed: true,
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
      ['escalate', false, 'Handed to you to decide']
    ])
  })

  it('narrates an accepted report that went to a person as a hand-off, not an acceptance', () => {
    // The shape `escalateVetoedRetry` records (`runner-settlement.ts`): rule `accept-report`, verdict
    // `accept`, and a `produced.escalation` — the report is accepted as a report but handed to a
    // person to act on, so "Accepted the output" would say the opposite (review 11A R11A-R2-2).
    const view = toDecisionView(
      record({
        rule: 'accept-report',
        verdict: {
          kind: 'accept',
          reason:
            'the run left a report; the replacement waits for a person because retry-run is vetoed'
        },
        produced: { escalation: { projectEventId: 3, kind: 'decision-pending' } }
      }),
      false
    )
    expect(view.escalated).toBe(true)
    expect(view.produced).toEqual({ escalation: { projectEventId: 3, kind: 'decision-pending' } })

    const log = summarizeDecisions(
      [
        view,
        decision({
          id: 3,
          at: 300,
          rule: 'accept-report',
          verdict: { kind: 'accept', reason: 'the report proves the acceptance criteria' }
        })
      ],
      0
    )
    expect(log.rows.map((row) => [row.kind, row.escalated, row.headline])).toEqual([
      ['accept', false, 'Accepted the output'],
      ['accept', true, 'Handed to you to decide what to do with the output']
    ])
  })

  it('recognises a veto through the masked view production actually reads', () => {
    // The renderer never sees the raw reason (R11-8 masks it), so a prefix test on the view would be
    // dead code. `toDecisionView` carries the veto as a fact computed before masking (review 11A B2).
    const view = toDecisionView(record(), false)
    expect(view.verdict.reason).not.toBe(record().verdict.reason)
    expect(view.vetoed).toBe(true)

    const log = summarizeDecisions([view], 0)
    expect(log.rows).toEqual([expect.objectContaining({ kind: 'escalate', vetoed: true })])
  })

  it('marks a non-vetoed decision as not vetoed through the view too', () => {
    const view = toDecisionView(
      record({ verdict: { kind: 'retry', reason: 'the run failed and has attempts left' } }),
      false
    )
    expect(view.vetoed).toBe(false)
    expect(summarizeDecisions([view], 0).rows[0]?.vetoed).toBe(false)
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

describe('card copy follows the current language', () => {
  const originalLanguage = i18n.language

  afterEach(async () => {
    await i18n.changeLanguage(originalLanguage)
  })

  it('resolves titles and the budget note per call, not at module load', async () => {
    i18n.addResourceBundle('es', 'translation', {
      auto: {
        components: {
          steward: {
            steward: {
              decisions: {
                cards: {
                  titleDecisionPending: 'Te toca decidir',
                  budgetResume: 'Sin tareas nuevas hoy'
                }
              }
            }
          }
        }
      }
    })
    await i18n.changeLanguage('es')
    expect(cardTitle('decision-pending')).toBe('Te toca decidir')
    expect(cardSpecOf('budget-stop')?.note).toBe('Sin tareas nuevas hoy')

    await i18n.changeLanguage('en')
    expect(cardTitle('decision-pending')).toBe('Needs your call')
    expect(cardSpecOf('budget-stop')?.note).toBe(
      'No new tasks today; dispatch resumes tomorrow at 00:00'
    )
  })
})

describe('minutesAgo', () => {
  it('rounds down and never counts a future stamp as time passing', () => {
    expect(minutesAgo(100, 5 * 60_000 + 59_999 + 100)).toBe(5)
    expect(minutesAgo(200, 100)).toBe(0)
    expect(minutesAgo(null, 10_000_000)).toBeNull()
  })
})

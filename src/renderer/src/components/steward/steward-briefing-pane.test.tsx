// @vitest-environment happy-dom

/**
 * 接班会's screen contract (§7.4 / §9): it has no empty state. When `buildBriefing` has nothing to
 * say the pane renders nothing at all — no heading, no "all clear", no card. The two headings carry
 * the time anchor's honesty: a first visit talks about the ledger, a return talks about the gap.
 */

import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  StewardDecisionView,
  StewardProjectEventView,
  StewardRunView
} from '../../../../shared/steward-view-types'

import { StewardBriefingPane } from './steward-briefing-pane'

const NOW = 10_000_000

function makeDecision(overrides: Partial<StewardDecisionView> = {}): StewardDecisionView {
  return {
    id: 1,
    at: NOW - 5 * 60_000,
    projectId: 'project-1',
    taskId: null,
    runId: null,
    triggerId: 'trigger-1',
    stage: 'applied',
    rule: 'dispatch-task',
    verdict: { kind: 'dispatch', reason: 'a task was due' },
    vetoed: false,
    escalated: false,
    input: { message: '', runIds: [], taskIds: [] },
    produced: null,
    ruleVersion: 1,
    snapshotDigest: 'a'.repeat(64),
    ...overrides
  }
}

function makeRun(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'finished',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/work/orca',
    cwd: '/work/orca',
    updatedAt: 20,
    startedAt: 10,
    endedAt: 20,
    exit: null,
    handled: false,
    attemptOf: null,
    ...overrides
  }
}

function makeEvent(overrides: Partial<StewardProjectEventView> = {}): StewardProjectEventView {
  return {
    id: 1,
    projectId: 'project-1',
    kind: 'launch-failed',
    at: 30,
    payloadBytes: 2,
    payload: '{}',
    handled: false,
    hasRun: false,
    ...overrides
  }
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('StewardBriefingPane', () => {
  it('renders only the positioning notice when there is nothing to narrate', () => {
    const { container } = render(
      <StewardBriefingPane
        runs={[makeRun({ startedAt: 10, endedAt: 20 })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={1_000}
      />
    )

    expect(container.textContent).toContain(
      'The steward only moves while Orca runs; closing it stops it (M4).'
    )
    // Health is still silence: no heading and no "all clear" sentence.
    expect(container.querySelector('h2')).toBeNull()
  })

  it('says it could not read the anchor instead of looking like silence', () => {
    const { getByRole, queryByText } = render(
      <StewardBriefingPane
        runs={[makeRun({ state: 'needs-human' })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={null}
        anchorReadFailed
      />
    )

    expect(getByRole('alert').textContent).toBe('The briefing could not be read.')
    // A failure is named, never turned into narrative the ledger did not provide.
    expect(queryByText('Since you last looked')).toBeNull()
    expect(queryByText('The ledger already holds this')).toBeNull()
  })

  it('keeps the positioning notice while the visit anchor is still being read', () => {
    const { container } = render(
      <StewardBriefingPane
        runs={[makeRun({ state: 'needs-human' })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={null}
      />
    )

    expect(container.textContent).toContain(
      'The steward only moves while Orca runs; closing it stops it (M4).'
    )
    // Without the anchor there is no gap to narrate yet.
    expect(container.querySelector('h2')).toBeNull()
  })

  it('narrates the gap since the last visit, one line per kind of change', () => {
    const { getByText, queryByText } = render(
      <StewardBriefingPane
        runs={[
          makeRun({ id: 'run-1', state: 'running', startedAt: 1_200, endedAt: null }),
          makeRun({
            id: 'run-2',
            state: 'needs-human',
            startedAt: 10,
            endedAt: 20,
            updatedAt: 1_400
          })
        ]}
        projectEvents={{ 'project-1': [makeEvent({ at: 1_300 })] }}
        pendingRuns={[
          makeRun({
            id: 'run-2',
            state: 'needs-human',
            startedAt: 10,
            endedAt: 20,
            updatedAt: 1_400
          })
        ]}
        pendingProjectEvents={{ 'project-1': [makeEvent({ at: 1_300 })] }}
        lastSeenAt={1_000}
      />
    )

    expect(getByText('Since you last looked')).toBeTruthy()
    expect(getByText('One session started')).toBeTruthy()
    expect(getByText('One launch failed before it started')).toBeTruthy()
    // The launch failure is a decision of its own, so the run and the event both count.
    expect(getByText('2 decisions appeared that need you')).toBeTruthy()
    expect(getByText('2 decisions are waiting for you in all')).toBeTruthy()
    expect(queryByText('1 session ended')).toBeNull()
  })

  it('speaks about the ledger, not about a gap, on a first visit', () => {
    const { getByText, queryByText } = render(
      <StewardBriefingPane
        runs={[makeRun({ id: 'run-1', state: 'finished', startedAt: 10, endedAt: 20 })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={0}
      />
    )

    expect(getByText('The ledger already holds this')).toBeTruthy()
    expect(getByText('One session started')).toBeTruthy()
    expect(getByText('One session ended')).toBeTruthy()
    expect(queryByText('Since you last looked')).toBeNull()
  })

  it('counts a waiting decision once, as waiting, when nothing new arrived', () => {
    const waiting = makeRun({ state: 'needs-human', startedAt: 10, endedAt: 20, updatedAt: 20 })
    const { getByText, queryByText } = render(
      <StewardBriefingPane
        runs={[waiting]}
        projectEvents={{}}
        pendingRuns={[waiting]}
        pendingProjectEvents={{}}
        lastSeenAt={1_000}
      />
    )

    expect(getByText('One earlier decision still waits for you')).toBeTruthy()
    expect(queryByText('One decision appeared that needs you')).toBeNull()
  })

  it('still speaks about a decision the window has moved past (§2.1)', () => {
    const oldDecision = makeRun({
      state: 'needs-human',
      startedAt: 10,
      endedAt: 20,
      updatedAt: 20
    })
    const { container, getByText } = render(
      <StewardBriefingPane
        runs={[]}
        projectEvents={{}}
        pendingRuns={[oldDecision]}
        pendingProjectEvents={{}}
        lastSeenAt={1_000}
      />
    )

    // Nothing happened since the anchor, but something old still waits: silence would be a lie.
    expect(container.querySelector('section')).not.toBeNull()
    expect(getByText('One earlier decision still waits for you')).toBeTruthy()
  })
})

describe('StewardBriefingPane M3 positioning and log', () => {
  it('always shows the runtime notice and how long ago the steward last judged', () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const { container } = render(
      <StewardBriefingPane
        runs={[]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={0}
        decisions={[makeDecision({ at: NOW - 5 * 60_000 })]}
      />
    )

    expect(container.textContent).toContain(
      'The steward only moves while Orca runs; closing it stops it (M4).'
    )
    expect(container.textContent).toContain('Last judgement 5 minutes ago')
  })

  it('says the steward has not judged yet when the ledger holds no decision', () => {
    const { container } = render(
      <StewardBriefingPane
        runs={[]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={0}
        decisions={[]}
      />
    )
    expect(container.textContent).toContain('The steward has not judged anything yet')
  })

  it('lists only dispatch/accept/escalate/retry and folds waits into one line', () => {
    const { container } = render(
      <StewardBriefingPane
        runs={[]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={0}
        decisions={[
          makeDecision({ id: 1, at: 100, verdict: { kind: 'dispatch', reason: 'due' } }),
          makeDecision({ id: 2, at: 200, verdict: { kind: 'wait', reason: '' } }),
          makeDecision({ id: 3, at: 300, verdict: { kind: 'wait', reason: '' } }),
          makeDecision({ id: 4, at: 400, verdict: { kind: 'wait', reason: '' } }),
          makeDecision({ id: 5, at: 500, verdict: { kind: 'budget', reason: 'spent' } }),
          makeDecision({ id: 6, at: 600, verdict: { kind: 'defer', reason: 'queued' } }),
          makeDecision({ id: 7, at: 700, verdict: { kind: 'accept', reason: 'passed' } }),
          makeDecision({ id: 8, at: 800, verdict: { kind: 'escalate', reason: 'no criteria' } }),
          makeDecision({ id: 9, at: 900, verdict: { kind: 'retry', reason: 'attempts left' } })
        ]}
      />
    )

    const text = container.textContent ?? ''
    expect(text).toContain('Dispatched a task')
    expect(text).toContain('Accepted the output')
    expect(text).toContain('Handed to you to decide')
    expect(text).toContain('Will retry once')
    // The waits, budget and deferrals are one summary line, never rows of their own.
    expect(text).toContain('Also: 3 waits, 1 budget stops, 1 queued')
    expect(container.querySelectorAll('[data-steward-log-row]')).toHaveLength(4)
    expect(container.querySelector('[data-steward-log-folded]')).not.toBeNull()
    expect(text).not.toContain('the rule table named no rule')
  })

  it('starts the log from the visit anchor and keeps old rows out', () => {
    const { container } = render(
      <StewardBriefingPane
        runs={[]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={500}
        decisions={[
          makeDecision({ id: 1, at: 100, verdict: { kind: 'dispatch', reason: 'before' } }),
          makeDecision({ id: 2, at: 900, verdict: { kind: 'dispatch', reason: 'after' } })
        ]}
      />
    )
    expect(container.textContent).toContain('Dispatched a task')
    // One row either way; the one before the anchor is not narrated as news.
    const logRows = [...container.querySelectorAll('[data-steward-log-row]')]
    expect(logRows).toHaveLength(1)
    expect(logRows[0]?.getAttribute('data-steward-log-row')).toBe('2')
    expect(container.querySelector('[data-steward-log-folded]')).toBeNull()
  })

  it('does not let the unpriced count break the silence rule', () => {
    const { container } = render(
      <StewardBriefingPane
        runs={[makeRun({ startedAt: 10, endedAt: 20 })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={1000}
        unpricedEndedRuns={2}
      />
    )

    expect(container.querySelector('h2')).toBeNull()
  })

  it('marks a run-counted budget on the briefing, and says nothing about a basis nobody recorded', () => {
    const runCounted = render(
      <StewardBriefingPane
        runs={[makeRun({ startedAt: 10, endedAt: 20 })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={1000}
        budgetBasis="run-count"
      />
    )
    // Mutation: never render the note → an orcad-hosted ledger silently counts runs while a person
    // believes the dollar caps in settings are being compared.
    expect(
      runCounted.container
        .querySelector('[data-steward-budget-basis]')
        ?.getAttribute('data-steward-budget-basis')
    ).toBe('run-count')
    runCounted.unmount()

    const unrecorded = render(
      <StewardBriefingPane
        runs={[makeRun({ startedAt: 10, endedAt: 20 })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={1000}
      />
    )
    expect(unrecorded.container.querySelector('[data-steward-budget-basis]')).toBeNull()
  })
})

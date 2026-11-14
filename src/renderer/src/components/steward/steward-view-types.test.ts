/**
 * The pending-decision predicates, and the one rule both the decisions list and Task 8's badge read.
 *
 * These are pure function tests: no DOM, no IPC. The point of the file is the `handled` half of the
 * rule — an answered decision stops being pending, which is what makes the count drop to zero once a
 * person has looked at everything.
 */
import { describe, expect, it } from 'vitest'
import {
  isPendingProjectEventView,
  isPendingRunView,
  type StewardProjectEventView,
  type StewardRunView
} from '../../../../shared/steward-view-types'
import {
  countPending,
  isPendingDecision,
  isPendingProjectEvent,
  isPendingRun,
  isPendingProjectEventKind,
  isPendingRunState
} from './steward-view-types'

function run(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'needs-human',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/repo',
    cwd: '/repo',
    updatedAt: 100,
    startedAt: 50,
    endedAt: null,
    exit: null,
    handled: false,
    attemptOf: null,
    ...overrides
  }
}

function projectEvent(overrides: Partial<StewardProjectEventView> = {}): StewardProjectEventView {
  return {
    id: 1,
    projectId: 'project-1',
    kind: 'launch-failed',
    at: 10,
    payloadBytes: 2,
    handled: false,
    hasRun: false,
    payload: '{}',
    ...overrides
  }
}

describe('isPendingRun', () => {
  it('is true for a needs-human run nobody has answered', () => {
    expect(isPendingRun(run({ state: 'needs-human', handled: false }))).toBe(true)
  })

  it('is false once a person has answered it, even though the state stays needs-human', () => {
    expect(isPendingRun(run({ state: 'needs-human', handled: true }))).toBe(false)
  })

  it('is false for every state that is not needs-human', () => {
    const states: StewardRunView['state'][] = [
      'launching',
      'running',
      'recovering',
      'finished',
      'failed',
      'archived'
    ]
    for (const state of states) {
      expect(isPendingRun(run({ state, handled: false }))).toBe(false)
    }
  })
})

describe('isPendingProjectEvent', () => {
  it('is true for a launch failure nobody has answered', () => {
    expect(isPendingProjectEvent(projectEvent({ kind: 'launch-failed', handled: false }))).toBe(
      true
    )
  })

  it('is false once a person has answered it', () => {
    expect(isPendingProjectEvent(projectEvent({ kind: 'launch-failed', handled: true }))).toBe(
      false
    )
  })

  it('is false for the two kinds that are not decisions', () => {
    expect(isPendingProjectEvent(projectEvent({ kind: 'note', handled: false }))).toBe(false)
    expect(
      isPendingProjectEvent(projectEvent({ kind: 'permission-changed', handled: false }))
    ).toBe(false)
  })
})

describe('isPendingDecision', () => {
  it('routes a run and a project event through the same answer', () => {
    expect(isPendingDecision(run())).toBe(true)
    expect(isPendingDecision(projectEvent())).toBe(true)
    expect(isPendingDecision(run({ handled: true }))).toBe(false)
    expect(isPendingDecision(projectEvent({ handled: true }))).toBe(false)
  })
})

describe('one pending rule for main, the CLI and the view', () => {
  it('re-exports the shared predicates instead of holding a second copy', () => {
    // Identity, not behaviour: a local re-implementation would pass every test above while letting
    // the main-process filter and the renderer count drift apart. Sharing the function is the fix.
    expect(isPendingRun).toBe(isPendingRunView)
    expect(isPendingProjectEvent).toBe(isPendingProjectEventView)
    expect(isPendingRunState('needs-human')).toBe(true)
    expect(isPendingProjectEventKind('launch-failed')).toBe(true)
  })
})

describe('countPending', () => {
  it('counts the runs and project events still waiting on a person', () => {
    expect(
      countPending([run({ id: 'a' }), run({ id: 'b', state: 'running' }), run({ id: 'c' })], {
        'project-1': [projectEvent({ id: 1 })],
        'project-2': []
      })
    ).toBe(3)
  })

  it('stops counting anything a person has already answered', () => {
    expect(
      countPending(
        [
          run({ id: 'answered', handled: true }),
          run({ id: 'waiting', handled: false }),
          run({ id: 'healthy', state: 'running', handled: false })
        ],
        {
          'project-1': [
            projectEvent({ id: 1, handled: true }),
            projectEvent({ id: 2, handled: false }),
            projectEvent({ id: 3, kind: 'note', handled: false })
          ]
        }
      )
    ).toBe(2)
  })

  it('is zero when everything has been answered, which is what retires the badge', () => {
    expect(
      countPending([run({ handled: true })], {
        'project-1': [projectEvent({ handled: true })]
      })
    ).toBe(0)
  })
})

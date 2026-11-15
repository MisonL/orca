import { describe, expect, it } from 'vitest'
import type { StewardProjectEventView, StewardRunView } from './steward-view-types'
import {
  MAX_ATTEMPTS,
  outcomeStateOf,
  projectOutcomes,
  splitOutcomeGroups,
  type OutcomeRunInput,
  type OutcomeTaskInput
} from './steward-outcome-projection'

const RUNNING: StewardRunView['state'] = 'running'
const FINISHED: StewardRunView['state'] = 'finished'
const FAILED: StewardRunView['state'] = 'failed'

function runInput(overrides: Partial<OutcomeRunInput> = {}): OutcomeRunInput {
  return {
    run: {
      id: 'run-1',
      taskId: 'task-1',
      state: RUNNING,
      handled: true,
      startedAt: 1_000,
      endedAt: null
    },
    outcome: null,
    commandCount: 0,
    changed: null,
    hasReport: false,
    evidencePassed: false,
    branch: null,
    prUrl: null,
    ...overrides
  }
}

function taskInput(overrides: Partial<OutcomeTaskInput> = {}): OutcomeTaskInput {
  return {
    task: { id: 'task-1', projectId: 'project-1', goal: '把登录页改成两步验证', attemptCount: 0 },
    runs: [runInput()],
    projectEvents: [] as readonly StewardProjectEventView[],
    ...overrides
  }
}

describe('outcomeStateOf — the five states, in the design’s order', () => {
  it('accepted wins over everything: an accepted outcome is the work being done', () => {
    expect(
      outcomeStateOf({
        outcome: 'accepted',
        runState: FINISHED,
        hasReport: true,
        evidencePassed: true,
        attempt: 1
      })
    ).toBe('accepted')
  })

  it('awaiting-review: a report passed its evidence and nobody answered yet', () => {
    expect(
      outcomeStateOf({
        outcome: null,
        runState: FINISHED,
        hasReport: true,
        evidencePassed: true,
        attempt: 1
      })
    ).toBe('awaiting-review')
  })

  it('running: a live attempt wins over the report/evidence rule', () => {
    expect(
      outcomeStateOf({
        outcome: null,
        runState: RUNNING,
        hasReport: false,
        evidencePassed: false,
        attempt: 1
      })
    ).toBe('running')
  })

  it('retrying: a failure with an attempt left is not abandoned', () => {
    expect(
      outcomeStateOf({
        outcome: 'failed',
        runState: FAILED,
        hasReport: true,
        evidencePassed: false,
        attempt: MAX_ATTEMPTS - 1
      })
    ).toBe('retrying')
  })

  it('abandoned: attempts spent', () => {
    expect(
      outcomeStateOf({
        outcome: 'failed',
        runState: FAILED,
        hasReport: true,
        evidencePassed: false,
        attempt: MAX_ATTEMPTS
      })
    ).toBe('abandoned')
  })

  it('a report that did NOT pass evidence is not awaiting-review', () => {
    expect(
      outcomeStateOf({
        outcome: null,
        runState: FINISHED,
        hasReport: true,
        evidencePassed: false,
        attempt: 1
      })
    ).toBe('retrying')
  })
})

describe('projectOutcomes — every number comes from recorded facts', () => {
  it('cites the command count and the change set, never the goal text', () => {
    const [row] = projectOutcomes([
      taskInput({
        task: {
          id: 'task-1',
          projectId: 'project-1',
          goal: '把登录页改成两步验证',
          attemptCount: 1
        },
        runs: [
          runInput({
            run: {
              id: 'run-1',
              taskId: 'task-1',
              state: FINISHED,
              handled: true,
              startedAt: 1_000,
              endedAt: 2_000
            },
            outcome: 'accepted',
            commandCount: 3,
            changed: { files: 4, insertions: 120, deletions: 40 },
            hasReport: true,
            evidencePassed: true,
            branch: 'steward/abc12345',
            prUrl: 'https://github.com/acme/orca/pull/123'
          })
        ]
      })
    ])
    expect(row.state).toBe('accepted')
    expect(row.attempt).toBe(2)
    expect(row.evidence).toEqual({ commands: 3, filesChanged: 4, insertions: 120, deletions: 40 })
    expect(row.title).toBe('把登录页改成两步验证')
    expect(row.branch).toBe('steward/abc12345')
    expect(row.prUrl).toBe('https://github.com/acme/orca/pull/123')
  })

  it('the newest attempt supplies the numbers: an earlier attempt’s work is not credited', () => {
    const [row] = projectOutcomes([
      taskInput({
        runs: [
          runInput({
            run: {
              id: 'run-1',
              taskId: 'task-1',
              state: FAILED,
              handled: true,
              startedAt: 1_000,
              endedAt: 2_000
            },
            commandCount: 9,
            changed: { files: 9, insertions: 900, deletions: 900 }
          }),
          runInput({
            run: {
              id: 'run-2',
              taskId: 'task-1',
              state: FINISHED,
              handled: true,
              startedAt: 3_000,
              endedAt: 4_000
            },
            outcome: 'accepted',
            commandCount: 1,
            changed: { files: 1, insertions: 2, deletions: 0 }
          })
        ]
      })
    ])
    expect(row.evidence).toEqual({ commands: 1, filesChanged: 1, insertions: 2, deletions: 0 })
  })

  it('a task whose run cannot read git reports zero files instead of inventing them', () => {
    const [row] = projectOutcomes([
      taskInput({ runs: [runInput({ commandCount: 2, changed: null })] })
    ])
    expect(row.evidence.commands).toBe(2)
    expect(row.evidence).toEqual({ commands: 2, filesChanged: 0, insertions: 0, deletions: 0 })
  })

  it('a task with no runs at all is not a row', () => {
    expect(projectOutcomes([taskInput({ runs: [] })])).toEqual([])
  })

  it('an attempt count of zero reports attempt 1, not 0', () => {
    const [row] = projectOutcomes([
      taskInput({ task: { id: 't', projectId: 'p', goal: 'g', attemptCount: 0 } })
    ])
    expect(row.attempt).toBe(1)
  })
})

describe('splitOutcomeGroups — running and retrying belong to their own section', () => {
  it('splits the five states into outcomes and in-progress', () => {
    const rows = projectOutcomes([
      taskInput({
        task: { id: 'a', projectId: 'p', goal: 'g', attemptCount: 1 },
        runs: [runInput({ outcome: 'accepted' })]
      }),
      taskInput({
        task: { id: 'b', projectId: 'p', goal: 'g', attemptCount: 0 },
        runs: [runInput()]
      }),
      taskInput({
        task: { id: 'c', projectId: 'p', goal: 'g', attemptCount: 1 },
        runs: [
          runInput({
            run: { id: 'r', taskId: 'c', state: FAILED, handled: true, startedAt: 1, endedAt: 2 },
            outcome: 'failed'
          })
        ]
      }),
      taskInput({
        task: { id: 'd', projectId: 'p', goal: 'g', attemptCount: MAX_ATTEMPTS },
        runs: [
          runInput({
            run: { id: 'r', taskId: 'd', state: FAILED, handled: true, startedAt: 1, endedAt: 2 },
            outcome: 'failed'
          })
        ]
      })
    ])
    const { outcomes, inProgress } = splitOutcomeGroups(rows)
    expect(outcomes.map((row) => row.taskId)).toEqual(['a', 'd'])
    expect(inProgress.map((row) => row.taskId).sort()).toEqual(['b', 'c'])
  })
})

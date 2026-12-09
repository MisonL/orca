/**
 * Look identity on the task row (M5 §4.2): whoever creates the task writes its source once, and a
 * retry of the same task inherits it — a retry is the same task, not a new provenance. `getTask` and
 * `isLookTask`/`isLookRun` are the readers every look judgement keys on.
 */
import { describe, expect, it } from 'vitest'
import { isLookRun, isLookTask } from '../look/look-identity'
import { makeStore } from './store-router-fixtures.test-support'

describe('task source', () => {
  it('records the source the dispatcher wrote and defaults to empty for everything else', () => {
    const s = makeStore()
    const look = s.beginAttemptRun({
      decisionId: 1,
      taskId: 't-look',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: null,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude',
      taskSource: 'look-around'
    })
    s.beginAttemptRun({
      decisionId: 2,
      taskId: 't-plain',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: null,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })
    expect(s.getTask('t-look')).toMatchObject({ id: 't-look', source: 'look-around' })
    expect(s.getTask('t-plain')).toMatchObject({ id: 't-plain', source: '' })
    expect(s.getTask('nope')).toBeNull()
    expect(isLookTask(s, 't-look')).toBe(true)
    expect(isLookTask(s, 't-plain')).toBe(false)
    expect(isLookRun(s, look.runId)).toBe(true)
  })

  it('keeps the source across a retry that does not restate it', () => {
    const s = makeStore()
    const first = s.beginAttemptRun({
      decisionId: 1,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: null,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude',
      taskSource: 'look-around'
    })
    s.beginAttemptRun({
      decisionId: 2,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: first.runId,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })
    expect(s.getTask('t1')).toMatchObject({ source: 'look-around', attemptCount: 2 })
  })
})

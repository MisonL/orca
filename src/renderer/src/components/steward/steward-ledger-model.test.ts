// @vitest-environment happy-dom

/**
 * The ledger's pure rules: recent-activity order (§8), §6.8 display names, the R11 timeline and the
 * D-M2-1 tier copy. The pane tests cover what the user sees; these pin the rules themselves.
 */

import { describe, expect, it } from 'vitest'
import { SENSITIVE_PLACEHOLDER } from '../../../../shared/steward-decision-view'
import type {
  StewardDecisionView,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunOutcomeView,
  StewardRunView,
  StewardTaskView
} from '../../../../shared/steward-view-types'
import {
  buildLedgerProjects,
  buildProjectTimeline,
  exitReasonLabel,
  permissionLevelHint,
  projectDisplayName,
  runStateLabel
} from './steward-ledger-model'
import {
  groupProjectSessions,
  runAttemptLabel,
  runOutcomeLabel,
  runPermissionLabel,
  taskAcceptedLabel,
  taskSummaryLabel,
  type StewardAttemptChain
} from './steward-task-model'

function makeProject(overrides: Partial<StewardProjectView> = {}): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::/work/orca',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1,
    ...overrides
  }
}

function makeRun(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'running',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/work/orca',
    cwd: '/work/orca',
    updatedAt: 100,
    startedAt: 50,
    endedAt: null,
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
    kind: 'note',
    at: 10,
    payloadBytes: 2,
    payload: '{}',
    handled: false,
    hasRun: false,
    ...overrides
  }
}

function makeTask(overrides: Partial<StewardTaskView> = {}): StewardTaskView {
  return {
    id: 'task-1',
    projectId: 'project-1',
    state: 'running',
    createdAt: 1,
    attemptCount: 1,
    summary: '…（含提示词，已隐藏）',
    ...overrides
  }
}

function makeOutcome(overrides: Partial<StewardRunOutcomeView> = {}): StewardRunOutcomeView {
  return {
    runId: 'run-1',
    outcome: 'accepted',
    decidedBy: 'human',
    at: 500,
    ...overrides
  }
}

/** A router judgement as `steward:listDecisions` hands it over; only `produced` matters here. */
function decisionView(
  overrides: Partial<Omit<StewardDecisionView, 'produced'>> & { produced?: unknown } = {}
): StewardDecisionView {
  return {
    id: 1,
    at: 100,
    projectId: 'project-1',
    taskId: 'task-1',
    runId: 'run-1',
    triggerId: 'message:m1',
    stage: 'applied',
    rule: 'dispatch-task',
    verdict: { kind: 'dispatch', reason: '…' },
    vetoed: false,
    escalated: false,
    input: { message: '…', runIds: [], taskIds: [] },
    produced: (overrides.produced ?? null) as StewardDecisionView['produced'],
    ruleVersion: 1,
    snapshotDigest: 'a'.repeat(64),
    ...(overrides as Partial<StewardDecisionView>)
  }
}

describe('buildLedgerProjects', () => {
  it('orders projects by their newest session or project event, not by ledger order', () => {
    const rows = buildLedgerProjects(
      [
        makeProject({ id: 'old' }),
        makeProject({ id: 'event-latest' }),
        makeProject({ id: 'run-latest' })
      ],
      [
        makeRun({ id: 'run-a', projectId: 'run-latest', updatedAt: 500 }),
        makeRun({ id: 'run-b', projectId: 'old', updatedAt: 100 })
      ],
      { 'event-latest': [makeEvent({ projectId: 'event-latest', at: 300 })] }
    )

    expect(rows.map((row) => row.project.id)).toEqual(['run-latest', 'event-latest', 'old'])
    expect(rows.map((row) => row.lastActivityAt)).toEqual([500, 300, 100])
  })

  it('puts a project with no sessions and no events last', () => {
    const rows = buildLedgerProjects(
      [makeProject({ id: 'silent' }), makeProject({ id: 'quiet' })],
      [makeRun({ projectId: 'quiet', updatedAt: 5 })],
      {}
    )

    expect(rows.map((row) => row.project.id)).toEqual(['quiet', 'silent'])
  })

  it('groups each session under its own project, newest first', () => {
    const rows = buildLedgerProjects(
      [makeProject({ id: 'a' }), makeProject({ id: 'b' })],
      [
        makeRun({ id: 'a-old', projectId: 'a', updatedAt: 10 }),
        makeRun({ id: 'b-1', projectId: 'b', updatedAt: 20 }),
        makeRun({ id: 'a-new', projectId: 'a', updatedAt: 30 })
      ],
      {}
    )

    const byId = new Map(rows.map((row) => [row.project.id, row.runs.map((run) => run.id)]))
    expect(byId.get('a')).toEqual(['a-new', 'a-old'])
    expect(byId.get('b')).toEqual(['b-1'])
  })

  it('tells two projects with the same folder apart by their parent folder', () => {
    const rows = buildLedgerProjects(
      [
        makeProject({ id: 'mine', worktreeId: 'repo::/work/alice/app' }),
        makeProject({ id: 'theirs', worktreeId: 'repo::/work/bob/app' })
      ],
      [],
      {}
    )

    expect(rows.map((row) => row.displayName)).toEqual(['/work/alice/app', '/work/bob/app'])
  })

  it('leaves a unique folder name alone', () => {
    const rows = buildLedgerProjects(
      [
        makeProject({ id: 'mine', worktreeId: 'repo::/work/alice/app' }),
        makeProject({ id: 'other', worktreeId: 'repo::/work/bob/tool' })
      ],
      [],
      {}
    )

    expect(rows.map((row) => row.displayName)).toEqual(['app', 'tool'])
  })
})

describe('projectDisplayName', () => {
  it('uses the worktree path basename, never the repo id or the task goal', () => {
    expect(projectDisplayName('repo::/work/orca')).toBe('orca')
  })

  it('drops a folder workspace instance suffix and ignores trailing separators', () => {
    expect(
      projectDisplayName('repo::/work/notes::workspace:8d1f4b8e-0000-4000-8000-000000000000')
    ).toBe('notes')
    expect(projectDisplayName('repo::C:\\work\\orca\\')).toBe('orca')
  })

  it('falls back to the raw id when it carries no path', () => {
    expect(projectDisplayName('not-a-worktree-id')).toBe('not-a-worktree-id')
  })
})

describe('buildProjectTimeline (R11)', () => {
  it('mixes project events with run lifecycle anchors, newest first, tagged by source', () => {
    const runs = [
      makeRun({
        id: 'run-a',
        startedAt: 100,
        endedAt: 400,
        exit: { code: 0, cause: { kind: 'exited', exitCode: 0 } }
      })
    ]
    const events = [makeEvent({ id: 7, kind: 'note', at: 200 })]

    const timeline = buildProjectTimeline(runs, events)

    expect(timeline.map((entry) => [entry.source, entry.kind, entry.at])).toEqual([
      ['run', 'run-ended', 400],
      ['project', 'note', 200],
      ['run', 'run-started', 100]
    ])
    expect(timeline[0]?.run?.exit).toEqual({ code: 0, cause: { kind: 'exited', exitCode: 0 } })
    expect(timeline[1]?.projectEvent?.id).toBe(7)
  })

  it('adds no end anchor for a session that has not ended', () => {
    const timeline = buildProjectTimeline([makeRun({ startedAt: 5 })], [])

    expect(timeline.map((entry) => entry.kind)).toEqual(['run-started'])
  })

  it('puts the later write first when timestamps tie (R12: at DESC, id DESC)', () => {
    const timeline = buildProjectTimeline(
      [],
      [makeEvent({ id: 3, at: 50 }), makeEvent({ id: 2, at: 50 }), makeEvent({ id: 9, at: 50 })]
    )

    expect(timeline.map((entry) => entry.projectEvent?.id)).toEqual([9, 3, 2])
  })

  it('orders a same-millisecond run anchor and project event deterministically', () => {
    const timeline = buildProjectTimeline(
      [makeRun({ id: 'run-a', startedAt: 50 })],
      [makeEvent({ id: 4, at: 50 })]
    )

    expect(timeline.map((entry) => entry.key)).toEqual(['run-started:run-a', 'event:4'])
  })
})

describe('groupProjectSessions (R11B-4)', () => {
  it('folds three attempts of one task into one chain, oldest attempt first', () => {
    const runs = [
      makeRun({ id: 'run-3', startedAt: 300, attemptOf: 'run-2' }),
      makeRun({ id: 'run-1', startedAt: 100, attemptOf: null }),
      makeRun({ id: 'run-2', startedAt: 200, attemptOf: 'run-1' })
    ]

    const grouped = groupProjectSessions(runs, [makeTask({ attemptCount: 3 })])

    expect(grouped.attempts).toHaveLength(1)
    expect(grouped.attempts[0]?.task.id).toBe('task-1')
    expect(grouped.attempts[0]?.runs.map((run) => run.id)).toEqual(['run-1', 'run-2', 'run-3'])
    expect(grouped.undispatched).toEqual([])
  })

  it('does not reorder a run whose attemptOf names a run outside its own chain', () => {
    // run-b says it replaces run-x, which is not part of task-1's chain. The row is shown, but the
    // view marks it rather than pretending it is a clean attempt after run-a.
    const runs = [
      makeRun({ id: 'run-a', startedAt: 100, attemptOf: null }),
      makeRun({ id: 'run-b', startedAt: 200, attemptOf: 'run-x' })
    ]

    const [chain] = groupProjectSessions(runs, [makeTask()]).attempts

    expect(chain?.runs.map((run) => run.id)).toEqual(['run-a', 'run-b'])
    expect(runAttemptLabel(chain?.runs[0] as StewardRunView, chain as StewardAttemptChain)).toBe(
      'Attempt 1'
    )
    expect(runAttemptLabel(chain?.runs[1] as StewardRunView, chain as StewardAttemptChain)).toBe(
      'Attempt 2 · replaces a run not in this chain'
    )
  })

  it('puts a run whose taskId the task table does not hold into the undispatched group', () => {
    const grouped = groupProjectSessions(
      [makeRun({ id: 'manual-1', taskId: 'task-manual' })],
      [makeTask()]
    )

    expect(grouped.attempts).toEqual([])
    expect(grouped.undispatched.map((run) => run.id)).toEqual(['manual-1'])
  })

  it('keeps a dispatched run with an empty pty id in its chain, never in the undispatched group', () => {
    const grouped = groupProjectSessions([makeRun({ id: 'run-boot', ptyId: '' })], [makeTask()])

    expect(grouped.attempts[0]?.runs.map((run) => run.id)).toEqual(['run-boot'])
    expect(grouped.undispatched).toEqual([])
  })

  it('keeps a session a person started for a known task in that task’s chain', () => {
    const runs = [
      makeRun({ id: 'run-1', startedAt: 100 }),
      makeRun({ id: 'manual', startedAt: 250, ptyId: 'pty-manual', attemptOf: null })
    ]

    const grouped = groupProjectSessions(runs, [makeTask({ attemptCount: 1 })])

    expect(grouped.attempts).toHaveLength(1)
    expect(grouped.attempts[0]?.runs.map((run) => run.id)).toEqual(['run-1', 'manual'])
    expect(grouped.undispatched).toEqual([])
  })

  it('orders tasks newest first and keeps the caller’s order for undispatched sessions', () => {
    // The pane's rows arrive most recently touched first; that block has no ordering fact of its
    // own, so it is kept exactly as the caller listed it.
    const grouped = groupProjectSessions(
      [
        makeRun({ id: 'run-old-task', taskId: 'task-old', startedAt: 10 }),
        makeRun({ id: 'run-new-task', taskId: 'task-new', startedAt: 50 }),
        makeRun({ id: 'manual-a', taskId: 'task-manual', startedAt: 30 }),
        makeRun({ id: 'manual-b', taskId: 'task-manual', startedAt: 70, updatedAt: 900 }),
        makeRun({ id: 'manual-c', taskId: 'task-manual', startedAt: 5, updatedAt: 950 })
      ],
      [makeTask({ id: 'task-old', createdAt: 5 }), makeTask({ id: 'task-new', createdAt: 40 })]
    )

    expect(grouped.attempts.map((chain) => chain.task.id)).toEqual(['task-new', 'task-old'])
    expect(grouped.undispatched.map((run) => run.id)).toEqual(['manual-a', 'manual-b', 'manual-c'])
  })

  it('orders a task’s attempts by when they started', () => {
    const grouped = groupProjectSessions(
      [
        makeRun({ id: 'late', startedAt: 500 }),
        makeRun({ id: 'early', startedAt: 100 }),
        makeRun({ id: 'middle', startedAt: 300 })
      ],
      [makeTask()]
    )

    expect(grouped.attempts[0]?.runs.map((run) => run.id)).toEqual(['early', 'middle', 'late'])
  })
})

describe('completion wording (R11B-6, §6.5)', () => {
  it('says Done for an accepted run, whatever the process state', () => {
    const label = runOutcomeLabel(makeRun({ state: 'finished' }), makeOutcome())

    expect(label.text).toBe('Done')
    expect(label.tone).toBe('done')
  })

  it('says the process exited, never Done, for a finished run with no accepted outcome', () => {
    for (const outcome of [undefined, makeOutcome({ outcome: 'evidence-passed' })]) {
      const label = runOutcomeLabel(makeRun({ state: 'finished' }), outcome)

      expect(label.text).toBe('Process exited')
      expect(label.text).not.toContain('Done')
    }
  })

  it('never calls an unstarted dispatch a finished process', () => {
    // A finished run with no pty is a dispatch the ledger booked but never took over: there was no
    // process to exit, so "Process exited" would name a fact that never happened (§6.5).
    const label = runOutcomeLabel(makeRun({ state: 'finished', ptyId: '' }), undefined)

    expect(label.text).not.toContain('Process exited')
    expect(label.text).not.toContain('Done')
    expect(label.text).toBe(runStateLabel('finished'))
  })

  it('never says Done for a run that stopped for a person or failed', () => {
    for (const state of ['needs-human', 'failed'] as const) {
      const label = runOutcomeLabel(makeRun({ state }), makeOutcome({ outcome: 'rejected' }))

      expect(label.text).not.toContain('Done')
    }
    const human = runOutcomeLabel(
      makeRun({ state: 'needs-human' }),
      makeOutcome({ outcome: 'evidence-passed' })
    )
    expect(human.text).not.toContain('Done')
    expect(human.text).toBe(runStateLabel('needs-human'))
  })

  it('calls a task done only when one of its runs was accepted', () => {
    const runs = [makeRun({ id: 'run-1', state: 'finished' }), makeRun({ id: 'run-2' })]

    expect(taskAcceptedLabel(runs, new Map())).toBe('Not done yet')
    expect(
      taskAcceptedLabel(
        runs,
        new Map([
          ['run-1', makeOutcome({ runId: 'run-1', outcome: 'evidence-passed' })],
          ['run-2', makeOutcome({ runId: 'run-2', outcome: 'accepted' })]
        ])
      )
    ).toBe('Done')
  })
})

describe('permission wording (R11B-5)', () => {
  it('names the permission a dispatch actually ran with and the one it asked for', () => {
    const run = makeRun({ id: 'run-1' })
    const decisions = [
      decisionView({
        produced: {
          dispatch: {
            runId: 'run-1',
            taskId: 'task-1',
            goal: 'x',
            readonly: false,
            agent: 'claude',
            worktreeId: 'repo::/work/orca',
            permission: { requested: 'standard', effective: 'default', enforced: false }
          }
        }
      })
    ]

    expect(runPermissionLabel(run, decisions)).toBe(
      'This run ran with: Default · asked for Standard'
    )
  })

  it('shows a permission the decision never recorded as Unknown rather than dropping the fact', () => {
    const run = makeRun({ id: 'run-1' })
    const decisions = [
      decisionView({
        produced: {
          dispatch: {
            runId: 'run-1',
            taskId: 'task-1',
            goal: 'x',
            readonly: false,
            agent: 'claude',
            worktreeId: 'repo::/work/orca',
            permission: { requested: 'restricted', effective: 'unknown', enforced: false }
          }
        }
      })
    ]

    expect(runPermissionLabel(run, decisions)).toBe(
      'This run ran with: Unknown · asked for Restricted'
    )
  })

  it('says Not recorded when no decision produced the run, or the decision carries no permission', () => {
    const run = makeRun({ id: 'run-1' })

    expect(runPermissionLabel(run, [])).toBe('This run ran with: Not recorded')
    expect(
      runPermissionLabel(run, [
        decisionView({
          produced: {
            dispatch: {
              runId: 'run-1',
              taskId: 'task-1',
              goal: 'x',
              readonly: false,
              agent: 'claude',
              worktreeId: 'repo::/work/orca'
            } as never
          }
        })
      ])
    ).toBe('This run ran with: Not recorded')
  })

  it('hides the goal summary from the IPC rather than showing the masked placeholder', () => {
    // The default read masks every goal; showing the placeholder as a task name would be noise, so
    // the row says the name is hidden and why the opt-in exists.
    expect(taskSummaryLabel(makeTask({ summary: SENSITIVE_PLACEHOLDER }))).toBe('Goal hidden')
    expect(taskSummaryLabel(makeTask({ summary: 'Ship the migration' }))).toBe('Ship the migration')
  })
})

describe('copy', () => {
  it('names the exit cause from the projection, never from a payload', () => {
    expect(exitReasonLabel({ code: 1, cause: { kind: 'exited', exitCode: 1 } })).toContain(
      'Exited with code 1'
    )
    expect(exitReasonLabel({ code: 137, cause: { kind: 'signaled', signal: 9 } })).toContain(
      'Killed by signal 9'
    )
    expect(exitReasonLabel({ code: 0, cause: { kind: 'operator_close' } })).toContain(
      'Closed by request'
    )
    expect(exitReasonLabel(null)).toBe('No exit recorded')
  })

  it('marks the restricted tier as attended-only (D-M2-1) and leaves the others unmarked', () => {
    expect(permissionLevelHint('restricted')).toBe(
      'For attended use; restrictions are not enforced unattended'
    )
    expect(permissionLevelHint('standard')).toBeNull()
    expect(permissionLevelHint('full')).toBeNull()
  })
})

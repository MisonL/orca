// @vitest-environment happy-dom

/**
 * The ledger's pure rules: recent-activity order (§8), §6.8 display names, the R11 timeline and the
 * D-M2-1 tier copy. The pane tests cover what the user sees; these pin the rules themselves.
 */

import { describe, expect, it } from 'vitest'
import type {
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import {
  buildLedgerProjects,
  buildProjectTimeline,
  exitReasonLabel,
  permissionLevelHint,
  projectDisplayName
} from './steward-ledger-model'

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
    ...overrides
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

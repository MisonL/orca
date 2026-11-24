/**
 * The decision list's pure rules: which entries are decisions at all, how the two categories merge,
 * and what a card calls the project it belongs to.
 *
 * Ordering is tested here rather than through the pane because the interesting cases are ties: a
 * blocked run and a failed launch recorded in the same millisecond must still come out in a stable
 * order, or a refresh could shuffle the list under the cursor.
 */
import { describe, expect, it } from 'vitest'
import type {
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import { buildDecisions, decisionTitle, runEventKindLabel } from './steward-decisions-model'
import { cardSpecOf } from './steward-decisions-cards'

function project(overrides: Partial<StewardProjectView> = {}): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::/work/orca',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1,
    ...overrides
  }
}

function run(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'needs-human',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/work/orca',
    cwd: '/work/orca',
    updatedAt: 100,
    startedAt: 50,
    endedAt: 400,
    exit: null,
    handled: false,
    attemptOf: null,
    ...overrides
  }
}

function event(overrides: Partial<StewardProjectEventView> = {}): StewardProjectEventView {
  return {
    id: 1,
    projectId: 'project-1',
    kind: 'launch-failed',
    at: 500,
    payloadBytes: 2,
    handled: false,
    hasRun: false,
    payload: '{}',
    ...overrides
  }
}

describe('buildDecisions', () => {
  it('merges blocked runs and failed launches into one list, newest first', () => {
    const decisions = buildDecisions(
      [project()],
      [
        run({ id: 'oldest', updatedAt: 100, endedAt: 100 }),
        run({ id: 'newest', updatedAt: 900, endedAt: 900 })
      ],
      { 'project-1': [event({ id: 7, at: 500 })] }
    )

    expect(decisions.pending.map((item) => item.key)).toEqual([
      'run:newest',
      'event:7',
      'run:oldest'
    ])
  })

  it('keeps a same-millisecond tie in one stable order, whichever source comes first', () => {
    const events = { 'project-1': [event({ id: 3, at: 500 })] }
    const runs = [run({ id: 'same', updatedAt: 500, endedAt: 500 })]

    const first = buildDecisions([project()], runs, events)
    const second = buildDecisions([project()], runs, events)

    // R12's key: a same-timestamp tie falls back to the key, descending, so the order never depends
    // on which source happened to be iterated first.
    expect(first.pending.map((item) => item.key)).toEqual(['run:same', 'event:3'])
    expect(second.pending.map((item) => item.key)).toEqual(first.pending.map((item) => item.key))
  })

  it('separates the answered entries from the ones still waiting', () => {
    const decisions = buildDecisions(
      [project()],
      [
        run({ id: 'answered', handled: true, updatedAt: 900, endedAt: 900 }),
        run({ id: 'waiting', updatedAt: 800, endedAt: 800 })
      ],
      { 'project-1': [event({ id: 4, handled: true, at: 700 })] }
    )

    expect(decisions.pending.map((item) => item.key)).toEqual(['run:waiting'])
    expect(decisions.handled.map((item) => item.key)).toEqual(['run:answered', 'event:4'])
  })

  it('dates a run by when it ended, so answering does not move the decision time', () => {
    const beforeAnswer = buildDecisions(
      [project()],
      [run({ id: 'stopped', endedAt: 90, updatedAt: 100 })],
      {}
    )
    // Confirming writes a `human-action` event, which refreshes `updatedAt` (here: 200). "Recently
    // handled" must still read as when the session stopped, not when a person clicked.
    const afterAnswer = buildDecisions(
      [project()],
      [run({ id: 'stopped', endedAt: 90, updatedAt: 200, handled: true })],
      {}
    )

    expect(beforeAnswer.pending[0]?.at).toBe(90)
    expect(afterAnswer.handled[0]?.at).toBe(90)
    // Identity and order survive the answer: the same fact, moved from one list to the other.
    expect(afterAnswer.handled[0]?.key).toBe(beforeAnswer.pending[0]?.key)
  })

  it('keeps the newest-first order when an answered decision refreshes its updatedAt', () => {
    const beforeAnswer = buildDecisions(
      [project()],
      [
        run({ id: 'older', endedAt: 100, updatedAt: 100 }),
        run({ id: 'newer', endedAt: 900, updatedAt: 900 })
      ],
      {}
    )
    const afterAnswer = buildDecisions(
      [project()],
      [
        run({ id: 'older', endedAt: 100, updatedAt: 100 }),
        run({ id: 'newer', endedAt: 900, updatedAt: 5_000, handled: true })
      ],
      {}
    )

    expect(beforeAnswer.pending.map((item) => item.key)).toEqual(['run:newer', 'run:older'])
    expect(afterAnswer.pending.map((item) => item.key)).toEqual(['run:older'])
    expect(afterAnswer.handled.map((item) => [item.key, item.at])).toEqual([['run:newer', 900]])
  })

  it('falls back to updatedAt for a run the ledger has not given an end', () => {
    const decisions = buildDecisions(
      [project()],
      [run({ id: 'no-end', endedAt: null, updatedAt: 700 })],
      {}
    )

    expect(decisions.pending[0]?.at).toBe(700)
  })

  it('leaves out a healthy run, a note and a permission change', () => {
    const decisions = buildDecisions([project()], [run({ id: 'busy', state: 'running' })], {
      'project-1': [event({ id: 1, kind: 'note' }), event({ id: 2, kind: 'permission-changed' })]
    })

    expect(decisions.pending).toEqual([])
    expect(decisions.handled).toEqual([])
  })

  it('names a decision after its worktree, and falls back to the project id when there is none', () => {
    const decisions = buildDecisions(
      [project({ id: 'known', worktreeId: 'repo::/work/orca' })],
      [],
      {
        known: [event({ id: 1, projectId: 'known', at: 900 })],
        unknown: [event({ id: 2, projectId: 'unknown', at: 800 })]
      }
    )

    expect(decisions.pending.map((item) => item.projectName)).toEqual(['orca', 'unknown'])
  })

  it('prefers the run’s own recorded path over its project’s', () => {
    const decisions = buildDecisions(
      [project({ id: 'project-1', worktreeId: 'repo::/work/orca' })],
      [run({ id: 'moved', worktreeId: 'repo::/work/elsewhere' })],
      {}
    )

    expect(decisions.pending[0]?.projectName).toBe('elsewhere')
  })

  it('names an upgrade interruption for what it was, not for an unknown process (§6.3)', () => {
    const upgrade = event({
      id: 9,
      kind: 'interrupted',
      at: 900,
      payload: JSON.stringify({ detail: 'interrupted-by-upgrade', version: '2.0.0', resume: true })
    })
    const stalled = event({
      id: 8,
      kind: 'interrupted',
      at: 800,
      payload: JSON.stringify({ detail: 'The host says the process is still alive' })
    })
    const decisions = buildDecisions([project()], [], { 'project-1': [upgrade, stalled] })
    const titleOf = (id: number): string | undefined => {
      const item = decisions.pending.find((candidate) => candidate.key === `event:${String(id)}`)
      return item === undefined ? undefined : decisionTitle(item)
    }
    // Mutation: title every `interrupted` event the same way → the upgrade card claims the process
    // state is unknown while the run was in fact continued by the upgrade.
    expect(titleOf(9)).not.toBe(titleOf(8))
    expect(titleOf(9)).not.toContain('interrupted-by-upgrade')
    // The watchdog stop keeps its own title.
    expect(titleOf(8)).toBe(cardSpecOf('interrupted')?.title)
  })
})

describe('runEventKindLabel', () => {
  it('words every event kind the ledger can record, including the answer itself', () => {
    const kinds = [
      'started',
      'prompt',
      'tool',
      'report',
      'human-input',
      'finished',
      'failed',
      'recovery',
      'archived',
      'human-action'
    ] as const

    const labels = kinds.map((kind) => runEventKindLabel(kind))
    expect(labels).toEqual([
      'Session started',
      'Prompt sent',
      'Tool ran',
      'Report',
      'Answer given',
      'Session finished',
      'Session failed',
      'Recovery',
      'Session archived',
      'Answered by a person'
    ])
  })
})

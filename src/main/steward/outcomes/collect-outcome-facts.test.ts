/**
 * 成果段's ledger assembly: the numbers a person checks must come from recorded facts.
 *
 * These tests use a hand-built store rather than a SQLite file: the assembly only asks the store for
 * three things (tasks, runs, events, outcomes), and a fake makes it obvious when that list grows.
 */

import { describe, expect, it } from 'vitest'
import type { LedgerStore } from '../ledger/store'
import type { StewardEvent, StewardRunSummary, StewardTask } from '../ledger/types'
import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import {
  collectOutcomeTaskFacts,
  evidencePassedFor,
  hasReportEvent,
  type OutcomeGitReader
} from './collect-outcome-facts'

function task(overrides: Partial<StewardTask> = {}): StewardTask {
  return {
    id: 'task-1',
    projectId: 'project-1',
    goal: '把登录页改成两步验证',
    acceptance: 'criteria',
    state: 'running',
    createdAt: 1,
    attemptCount: 0,
    acceptanceJson: null,
    parentTaskId: null,
    handledAt: null,
    ...overrides
  }
}

function run(overrides: Partial<StewardRunSummary> = {}): StewardRunSummary {
  return {
    id: 'run-1',
    taskId: 'task-1',
    projectId: 'project-1',
    state: 'finished',
    ptyId: 'pty-1',
    worktreeId: 'repo::/tmp/wt',
    cwd: '/tmp/wt',
    startedAt: 1_000,
    endedAt: 2_000,
    updatedAt: 2_000,
    handled: true,
    baseSha: 'abc123',
    ...overrides
  } as StewardRunSummary
}

function event(kind: StewardEvent['kind']): StewardEvent {
  return { id: 1, runId: 'run-1', kind, payload: '{}', at: 1 }
}

/** The smallest store the assembly reads; anything else on the interface throws loudly. */
function fakeStore(input: {
  tasks: StewardTask[]
  runs: StewardRunSummary[]
  events?: Record<string, StewardEvent[]>
  outcomes?: Record<string, StewardRunOutcome>
}): LedgerStore {
  const events = input.events ?? {}
  const outcomes = input.outcomes ?? {}
  return {
    listTasks: () => input.tasks,
    listRuns: () => input.runs,
    listEvents: (runId: string) => events[runId] ?? [],
    getOutcome: (runId: string) => outcomes[runId] ?? null
  } as unknown as LedgerStore
}

const git = (over: Partial<OutcomeGitReader> = {}): OutcomeGitReader => ({
  changed: async () => ({ paths: ['a.ts', 'b.ts'], unreadable: false }),
  lines: async () => ({ files: 2, insertions: 10, deletions: 3 }),
  branch: async () => 'main',
  ...over
})

describe('collectOutcomeTaskFacts', () => {
  it('counts command events and reports whether a report exists', async () => {
    const facts = await collectOutcomeTaskFacts({
      store: fakeStore({
        tasks: [task()],
        runs: [run()],
        events: {
          'run-1': [event('started'), event('command'), event('command'), event('report')]
        }
      }),
      git: git()
    })
    expect(facts[0].runs[0].commandCount).toBe(2)
    expect(facts[0].runs[0].hasReport).toBe(true)
  })

  it('reads the change set from git, not from anything the worker wrote', async () => {
    const facts = await collectOutcomeTaskFacts({
      store: fakeStore({ tasks: [task()], runs: [run()] }),
      git: git({ changed: async () => ({ paths: ['a.ts'], unreadable: false }) })
    })
    expect(facts[0].runs[0].changed).toEqual({ files: 1, insertions: 10, deletions: 3 })
  })

  it('an unreadable change set is null, never an empty one', async () => {
    const facts = await collectOutcomeTaskFacts({
      store: fakeStore({ tasks: [task()], runs: [run()] }),
      git: git({ changed: async () => ({ paths: ['a.ts'], unreadable: true }) })
    })
    expect(facts[0].runs[0].changed).toBeNull()
  })

  it('no git reader and no base sha both answer null rather than zero', async () => {
    const noGit = await collectOutcomeTaskFacts({
      store: fakeStore({ tasks: [task()], runs: [run()] }),
      git: null
    })
    expect(noGit[0].runs[0].changed).toBeNull()
    const noBase = await collectOutcomeTaskFacts({
      store: fakeStore({ tasks: [task()], runs: [run({ baseSha: null })] }),
      git: git()
    })
    expect(noBase[0].runs[0].changed).toBeNull()
  })

  it('a task with no runs is not a fact row', async () => {
    const facts = await collectOutcomeTaskFacts({
      store: fakeStore({ tasks: [task()], runs: [] }),
      git: git()
    })
    expect(facts).toEqual([])
  })

  it('carries the outcome kind through', async () => {
    const facts = await collectOutcomeTaskFacts({
      store: fakeStore({
        tasks: [task()],
        runs: [run()],
        outcomes: {
          'run-1': {
            runId: 'run-1',
            taskId: 'task-1',
            outcome: 'accepted',
            evidenceJson: '{}',
            decidedBy: 'human',
            at: 5
          }
        }
      }),
      git: git()
    })
    expect(facts[0].runs[0].outcome).toBe('accepted')
  })

  it('names the steward branch a run worked on, and never one the worker claims', async () => {
    const named = await collectOutcomeTaskFacts({
      store: fakeStore({ tasks: [task()], runs: [run()] }),
      git: git({ branch: async () => 'steward/1a2b3c4d' })
    })
    expect(named[0].runs[0].branch).toBe('steward/1a2b3c4d')
    // Mutation: accept whatever branch git reports → a run in the project's own checkout claims
    // `main` as the steward's deliverable, and the outcomes list offers a branch nobody created.
    const projectBranch = await collectOutcomeTaskFacts({
      store: fakeStore({ tasks: [task()], runs: [run()] }),
      git: git({ branch: async () => 'main' })
    })
    expect(projectBranch[0].runs[0].branch).toBeNull()
    const noGit = await collectOutcomeTaskFacts({
      store: fakeStore({ tasks: [task()], runs: [run()] }),
      git: null
    })
    expect(noGit[0].runs[0].branch).toBeNull()
    expect(named[0].runs[0].prUrl).toBeNull()
  })
})

describe('evidencePassedFor', () => {
  it.each([
    ['evidence-passed', true],
    ['accepted', true],
    ['rejected', false],
    ['failed', false],
    ['not-verified', false],
    [null, false]
  ] as const)('%s → %s', (outcome, expected) => {
    expect(evidencePassedFor(outcome)).toBe(expected)
  })
})

describe('hasReportEvent', () => {
  it('is true only when a report event exists', async () => {
    expect(hasReportEvent([event('command')])).toBe(false)
    expect(hasReportEvent([event('report')])).toBe(true)
  })
})

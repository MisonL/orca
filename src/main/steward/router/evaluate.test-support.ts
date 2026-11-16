/**
 * Fixtures shared by the rule-table tests: one clean snapshot that routes a message to
 * `dispatch-task`, and the two triggers whose judgements must differ (design C-M4-24, acceptance #2).
 * Plain data, no IO and no clock — the rules are pure, so their tests must be too.
 */
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { StewardRun, StewardTask } from '../ledger/types'
import type { DraftPlan, RouterSnapshot } from './rules'
import type { RunEvidence } from './evidence'

export const NOW = 1_700_000_000_000

export const CLEAN_ROUTE = {
  budget: { projectRunsToday: 1, globalRunsToday: 1 },
  budgetStopOpen: false,
  overrides: [] as RouterSnapshot['overrides'],
  projectPermission: 'standard' as RouterSnapshot['projectPermission']
} satisfies Partial<RouterSnapshot>

const run = (): StewardRun =>
  ({
    id: 'r0',
    projectId: 'p1',
    taskId: 't1',
    state: 'running',
    ptyId: 'pty-1'
  }) as unknown as StewardRun

const task = (): StewardTask =>
  ({
    id: 't1',
    projectId: 'p1',
    goal: 'g',
    state: 'running',
    attemptCount: 1,
    acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false })
  }) as StewardTask

/** A run that ended, for the triggers whose judgement reads its state. */
export function endedRun(): StewardRun {
  return { ...run(), id: 'r9', state: 'finished' } as StewardRun
}

/** The evidence of a run that left a report saying it ran the acceptance command successfully. */
export function passingEvidence(): RunEvidence {
  return {
    commandEvents: [{ id: 'c1', command: 'pnpm test', exitCode: 0 }],
    report: { summary: 'done', commands: [{ command: 'pnpm test', exitCode: 0 }], risks: '' },
    changedFiles: ['src/a.ts'],
    changedFilesUnreadable: false,
    readonly: false,
    readonlyUnreadable: false,
    reportUnreadable: false,
    baseSha: 'b',
    resultSha: 'r',
    bypassDetected: false
  }
}

/** A `run-ended` trigger for `endedRun()`. */
export function runEndedTrigger(): RouterTrigger {
  return {
    kind: 'run-ended',
    id: 'run:r9:inc1:exit:0',
    projectId: 'p1',
    runId: 'r9',
    cause: 'exited',
    exitCode: 0
  }
}

export function routedSnapshot(over: Partial<RouterSnapshot> = {}): RouterSnapshot {
  return {
    now: NOW,
    openRuns: [run()],
    targetRun: null,
    tasks: [task()],
    report: null,
    evidence: null,
    acceptance: null,
    budget: { ...CLEAN_ROUTE.budget },
    budgetStopOpen: CLEAN_ROUTE.budgetStopOpen,
    overrides: [],
    projectPermission: CLEAN_ROUTE.projectPermission,
    deferred: [],
    paused: { global: false, project: false, globalUntil: null },
    watchdogEnded: false,
    originInFlight: null,
    ...over
  }
}

export function messageTrigger(): RouterTrigger {
  return { kind: 'message', id: 'm1', projectId: 'p1', text: 'fix the build' }
}

export function tickTrigger(): RouterTrigger {
  return { kind: 'tick', id: `tick:p1:${String(NOW)}`, projectId: 'p1', now: NOW }
}

export function draftPlan(): DraftPlan {
  return {
    goal: 'fix the build',
    acceptance: { criteria: ['pnpm test passes'], readonly: false },
    agent: 'claude'
  }
}

/** An external event's trigger: the eighth rule's own shape (design §5.1, C-M4-15). */
export function externalTrigger(): RouterTrigger {
  return {
    kind: 'external',
    id: 'external:gh:1',
    projectId: 'p1',
    source: 'github',
    summary: 'issue #1 asks for a fix',
    rawRef: { source: 'github', externalId: 'gh:example/repo:issue:1' },
    plannedAt: null,
    originKey: 'gh:github.com:example/repo:issue:1'
  }
}

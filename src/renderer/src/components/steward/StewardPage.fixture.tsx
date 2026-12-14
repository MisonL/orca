/**
 * Dev-only previews of the Steward page for the component fixture explorer (`pnpm dev:fixtures`,
 * screenshots via `pnpm fixtures:shot`). The page is mounted with the web preload api plus stubs for
 * the steward channels, so every state here is real component code on real data shapes.
 */
import type { ReactNode } from 'react'
import type {
  StewardDecisionView,
  StewardOutcomeRow,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunOutcomeView,
  StewardRunView,
  StewardScheduleView,
  StewardTaskView
} from '../../../../shared/steward-view-types'
import { defineFixture } from '../../component-fixtures/component-fixture'
import StewardPage from './StewardPage'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = Date.now()

function project(id: string, worktreeId: string): StewardProjectView {
  return { id, worktreeId, kind: 'git', permissionLevel: 'standard', createdAt: NOW - 30 * HOUR }
}

function run(
  overrides: Partial<StewardRunView> & Pick<StewardRunView, 'id' | 'state' | 'projectId'>
): StewardRunView {
  const { id, state, projectId, ...rest } = overrides
  return {
    id,
    state,
    projectId,
    taskId: 'task-1',
    ptyId: `pty-${id}`,
    worktreeId: 'atlas::main',
    cwd: '/work/atlas',
    updatedAt: NOW - 20 * MINUTE,
    startedAt: NOW - 50 * MINUTE,
    endedAt: NOW - 20 * MINUTE,
    exit: null,
    handled: false,
    attemptOf: null,
    ...rest
  }
}

function event(
  id: number,
  projectId: string,
  kind: StewardProjectEventView['kind'],
  at: number,
  handled = false
): StewardProjectEventView {
  return {
    id,
    projectId,
    kind,
    at,
    payloadBytes: 2,
    payload: '{}',
    handled,
    hasRun: kind !== 'note' && kind !== 'budget-stop' && kind !== 'launch-failed'
  }
}

function decision(
  id: number,
  at: number,
  overrides: Partial<StewardDecisionView> = {}
): StewardDecisionView {
  return {
    id,
    at,
    projectId: 'p-atlas',
    taskId: null,
    runId: null,
    triggerId: `trigger-${id}`,
    stage: 'applied',
    rule: 'wait',
    verdict: { kind: 'wait', reason: 'no task is due' },
    vetoed: false,
    escalated: false,
    input: { message: '', runIds: [], taskIds: [] },
    produced: null,
    ruleVersion: 2,
    snapshotDigest: 'a'.repeat(64),
    ...overrides
  }
}

const PROJECTS = [project('p-atlas', 'atlas::main'), project('p-mercury', 'mercury::feature-queue')]

const RUNS = [
  run({
    id: 'run-a1',
    state: 'finished',
    projectId: 'p-atlas',
    taskId: 't1',
    startedAt: NOW - 80 * MINUTE,
    endedAt: NOW - 45 * MINUTE,
    updatedAt: NOW - 45 * MINUTE
  }),
  run({
    id: 'run-a2',
    state: 'running',
    projectId: 'p-atlas',
    taskId: 't2',
    startedAt: NOW - 6 * MINUTE,
    endedAt: null,
    updatedAt: NOW - 1 * MINUTE
  }),
  run({
    id: 'run-m1',
    state: 'finished',
    projectId: 'p-mercury',
    taskId: 'm1',
    worktreeId: 'mercury::feature-queue',
    cwd: '/work/mercury',
    startedAt: NOW - 5 * HOUR,
    endedAt: NOW - 4 * HOUR,
    updatedAt: NOW - 4 * HOUR
  }),
  run({
    id: 'run-m2',
    state: 'needs-human',
    projectId: 'p-mercury',
    taskId: 'm2',
    worktreeId: 'mercury::feature-queue',
    cwd: '/work/mercury',
    startedAt: NOW - 7 * HOUR,
    endedAt: NOW - 3 * HOUR,
    updatedAt: NOW - 3 * HOUR,
    handled: true
  })
]

const EVENTS: Record<string, StewardProjectEventView[]> = {
  'p-atlas': [
    event(11, 'p-atlas', 'evidence-passed', NOW - 42 * MINUTE, true),
    event(12, 'p-atlas', 'note', NOW - 2 * HOUR)
  ],
  'p-mercury': [
    event(21, 'p-mercury', 'stalled', NOW - 25 * MINUTE, true),
    event(22, 'p-mercury', 'permission-changed', NOW - 4 * HOUR)
  ]
}

const DECISIONS = [
  decision(3, NOW - 28 * MINUTE, {
    rule: 'dispatch-task',
    verdict: { kind: 'dispatch', reason: 'a task was due' }
  }),
  decision(2, NOW - 90 * MINUTE, {
    rule: 'accept-report',
    verdict: { kind: 'accept', reason: 'evidence passed' },
    projectId: 'p-atlas'
  }),
  decision(1, NOW - 3 * HOUR)
]

const OUTCOMES: Record<string, StewardRunOutcomeView> = {
  'run-a1': { runId: 'run-a1', outcome: 'accepted', decidedBy: 'evidence', at: NOW - 44 * MINUTE },
  'run-m1': { runId: 'run-m1', outcome: 'rejected', decidedBy: 'person', at: NOW - 3.5 * HOUR }
}

const TASKS: StewardTaskView[] = [
  {
    id: 't1',
    projectId: 'p-atlas',
    state: 'finished',
    createdAt: NOW - 2 * HOUR,
    attemptCount: 1,
    summary: 'Refresh the landing page copy'
  },
  {
    id: 't2',
    projectId: 'p-atlas',
    state: 'running',
    createdAt: NOW - 10 * MINUTE,
    attemptCount: 1,
    summary: 'Add retry to the importer'
  },
  {
    id: 'm1',
    projectId: 'p-mercury',
    state: 'finished',
    createdAt: NOW - 6 * HOUR,
    attemptCount: 1,
    summary: 'Migrate the timers table'
  },
  {
    id: 'm2',
    projectId: 'p-mercury',
    state: 'needs-human',
    createdAt: NOW - 8 * HOUR,
    attemptCount: 3,
    summary: 'Drop the legacy exporter'
  }
]

const SCHEDULES: StewardScheduleView[] = [
  {
    id: 's1',
    projectId: 'p-atlas',
    rrule: '0 9 * * 1-5',
    text: 'Weekdays at 9:00',
    parserVersion: 1,
    enabled: true,
    nextAt: NOW + 14 * HOUR,
    materializedUntil: NOW + 30 * 24 * HOUR,
    semanticsPinned: null,
    createdAt: NOW - 10 * 24 * HOUR
  }
]

const OUTCOME_ROWS: StewardOutcomeRow[] = [
  {
    projectId: 'p-atlas',
    taskId: 't1',
    title: 'Refresh the landing page copy',
    state: 'accepted',
    attempt: 1,
    evidence: { commands: 3, filesChanged: 3, insertions: 120, deletions: 40 },
    branch: 'steward/1a2b3c4d',
    prUrl: null
  },
  {
    projectId: 'p-atlas',
    taskId: 't2',
    title: 'Add retry to the importer',
    state: 'awaiting-review',
    attempt: 1,
    evidence: { commands: 2, filesChanged: 5, insertions: 210, deletions: 33 },
    branch: 'steward/9f8e7d6c',
    prUrl: null
  },
  {
    projectId: 'p-atlas',
    taskId: 't3',
    title: 'Bump the markdown renderer',
    state: 'running',
    attempt: 1,
    evidence: { commands: 0, filesChanged: 0, insertions: 0, deletions: 0 },
    branch: null,
    prUrl: null
  },
  {
    projectId: 'p-mercury',
    taskId: 'm1',
    title: 'Migrate the timers table',
    state: 'retrying',
    attempt: 2,
    evidence: { commands: 1, filesChanged: 2, insertions: 18, deletions: 4 },
    branch: null,
    prUrl: null
  },
  {
    projectId: 'p-mercury',
    taskId: 'm2',
    title: 'Drop the legacy exporter',
    state: 'abandoned',
    attempt: 3,
    evidence: { commands: 2, filesChanged: 1, insertions: 6, deletions: 210 },
    branch: null,
    prUrl: null
  }
]

type ApiData = {
  activeTab: string
  lastSeenAgoMs: number
  projects?: StewardProjectView[]
  runs?: StewardRunView[]
  events?: Record<string, StewardProjectEventView[]>
  decisions?: StewardDecisionView[]
  outcomeRows?: StewardOutcomeRow[]
}

function installApi(data: ApiData): void {
  const projects = data.projects ?? []
  const runs = data.runs ?? []
  const events = data.events ?? {}
  const pendingRuns = runs.filter((row) => row.state === 'needs-human' && !row.handled)
  Object.assign(window.api, {
    steward: {
      listProjects: async () => ({ projects }),
      listProjectEvents: async (args: { projectId: string }) => ({
        events: events[args.projectId] ?? []
      }),
      listRuns: async (args?: { onlyPending?: boolean }) => ({
        runs: args?.onlyPending ? pendingRuns : runs
      }),
      listTasks: async () => ({ tasks: TASKS }),
      listOutcomes: async (args: { runIds: string[] }) => ({
        outcomes: args.runIds.flatMap((id) => (OUTCOMES[id] === undefined ? [] : [OUTCOMES[id]]))
      }),
      listOutcomeRows: async () => ({ rows: data.outcomeRows ?? [] }),
      listSchedules: async () => ({ schedules: SCHEDULES }),
      listDecisions: async () => ({ decisions: data.decisions ?? [] }),
      getRun: async () => ({ events: [] }),
      setDecisionHandled: async () => ({ ok: true }),
      humanAction: async () => ({ ok: true }),
      submitMessage: async () => ({ ok: true }),
      setProjectPermission: async () => ({ ok: true }),
      addNote: async () => ({ ok: true }),
      onChanged: () => () => undefined
    },
    ui: {
      get: async () => ({
        stewardActiveTab: data.activeTab,
        lastSeenStewardAt: NOW - data.lastSeenAgoMs
      }),
      set: async () => undefined
    }
  })
}

/** The page needs a bounded box: its root is `h-full`, the fixture frame hugs content. */
function framed(page: ReactNode): ReactNode {
  return <div style={{ height: 760 }}>{page}</div>
}

export const briefingWithWork = defineFixture({
  width: 980,
  setup: () =>
    installApi({
      activeTab: 'briefing',
      lastSeenAgoMs: 3 * HOUR,
      projects: PROJECTS,
      runs: RUNS,
      events: EVENTS,
      decisions: DECISIONS,
      outcomeRows: OUTCOME_ROWS
    }),
  render: () => framed(<StewardPage />)
})

export const ledgerPopulated = defineFixture({
  width: 980,
  setup: () =>
    installApi({
      activeTab: 'ledger',
      lastSeenAgoMs: 3 * HOUR,
      projects: PROJECTS,
      runs: RUNS,
      events: EVENTS,
      decisions: DECISIONS,
      outcomeRows: OUTCOME_ROWS
    }),
  render: () => framed(<StewardPage />)
})

export const emptyLedger = defineFixture({
  width: 980,
  setup: () => installApi({ activeTab: 'ledger', lastSeenAgoMs: 0 }),
  render: () => framed(<StewardPage />)
})

export const errorBanner = defineFixture({
  width: 980,
  setup: () => {
    installApi({ activeTab: 'briefing', lastSeenAgoMs: 0 })
    Object.assign(window.api.steward, {
      listProjects: async () => ({ error: { code: 'steward_read_failed' } })
    })
  },
  render: () => framed(<StewardPage />)
})

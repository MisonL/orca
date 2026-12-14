/**
 * Dev-only previews of 待你拍板's card surface (`pnpm dev:fixtures`), covering every card kind at
 * once plus the expanded evidence and the recently-handled list. Pure pane, no page shell.
 */
import type {
  StewardDecisionView,
  StewardEventView,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import { defineFixture } from '../../component-fixtures/component-fixture'
import { StewardDecisionsPane } from './steward-decisions-pane'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = Date.now()

const PROJECTS: StewardProjectView[] = [
  {
    id: 'p-atlas',
    worktreeId: 'atlas::main',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: NOW - HOUR
  },
  {
    id: 'p-mercury',
    worktreeId: 'mercury::feature-queue',
    kind: 'git',
    permissionLevel: 'full',
    createdAt: NOW - HOUR
  }
]

const RUNS: StewardRunView[] = [
  {
    id: 'run-n1',
    state: 'needs-human',
    taskId: 't9',
    projectId: 'p-atlas',
    ptyId: 'pty-n1',
    worktreeId: 'atlas::main',
    cwd: '/work/atlas',
    updatedAt: NOW - 15 * MINUTE,
    startedAt: NOW - 40 * MINUTE,
    endedAt: NOW - 15 * MINUTE,
    exit: null,
    handled: false,
    attemptOf: null
  },
  {
    id: 'run-n2',
    state: 'needs-human',
    taskId: 'm7',
    projectId: 'p-mercury',
    ptyId: 'pty-n2',
    worktreeId: 'mercury::feature-queue',
    cwd: '/work/mercury',
    updatedAt: NOW - 4 * HOUR,
    startedAt: NOW - 5 * HOUR,
    endedAt: NOW - 4 * HOUR,
    exit: null,
    handled: true,
    attemptOf: null
  }
]

function event(
  id: number,
  kind: StewardProjectEventView['kind'],
  at: number,
  handled: boolean,
  hasRun: boolean
): StewardProjectEventView {
  return { id, projectId: 'p-atlas', kind, at, payloadBytes: 2, payload: '{}', handled, hasRun }
}

const EVENTS: Record<string, StewardProjectEventView[]> = {
  'p-atlas': [
    event(41, 'decision-pending', NOW - 8 * MINUTE, false, true),
    event(42, 'evidence-passed', NOW - 20 * MINUTE, false, true),
    event(43, 'router-error', NOW - 35 * MINUTE, false, false),
    event(44, 'stalled', NOW - 1 * HOUR, false, true),
    event(45, 'budget-stop', NOW - 2 * HOUR, false, false),
    event(46, 'progress-stalled', NOW - 2.5 * HOUR, false, true),
    event(47, 'launch-failed', NOW - 3 * HOUR, false, false),
    event(48, 'interrupted', NOW - 4 * HOUR, true, true)
  ],
  'p-mercury': []
}

function decision(
  overrides: Partial<StewardDecisionView> & Pick<StewardDecisionView, 'id'>
): StewardDecisionView {
  return {
    at: NOW - 8 * MINUTE,
    projectId: 'p-atlas',
    taskId: null,
    runId: null,
    triggerId: `trigger-${overrides.id}`,
    stage: 'applied',
    rule: 'wait',
    verdict: { kind: 'wait', reason: '' },
    vetoed: false,
    escalated: false,
    input: { message: '', runIds: [], taskIds: [] },
    produced: null,
    ruleVersion: 2,
    snapshotDigest: 'a'.repeat(64),
    ...overrides
  }
}

const DECISIONS: StewardDecisionView[] = [
  decision({
    id: 5,
    stage: 'pending',
    rule: 'dispatch-task',
    verdict: { kind: 'escalate', reason: 'the project is held for approval' },
    escalated: true,
    produced: { escalation: { projectEventId: 41, kind: 'decision-pending' } }
  }),
  decision({
    id: 4,
    at: NOW - 35 * MINUTE,
    rule: 'dispatch-task',
    verdict: { kind: 'dispatch', reason: 'a task was due' }
  })
]

const SESSION_EVENTS: StewardEventView[] = [
  { id: 1, runId: 'run-n1', kind: 'started', at: NOW - 40 * MINUTE, payloadBytes: 2 },
  { id: 2, runId: 'run-n1', kind: 'prompt', at: NOW - 39 * MINUTE, payloadBytes: 2 },
  { id: 3, runId: 'run-n1', kind: 'tool', at: NOW - 30 * MINUTE, payloadBytes: 2 },
  { id: 4, runId: 'run-n1', kind: 'report', at: NOW - 18 * MINUTE, payloadBytes: 2 },
  { id: 5, runId: 'run-n1', kind: 'finished', at: NOW - 15 * MINUTE, payloadBytes: 2 }
]

function installApi(): void {
  Object.assign(window.api, {
    steward: {
      getRun: async () => ({ run: RUNS[0], events: SESSION_EVENTS }),
      setDecisionHandled: async () => ({ ok: true }),
      humanAction: async () => ({ ok: true })
    }
  })
}

const EMPTY_PENDING: Record<string, StewardProjectEventView[]> = { 'p-atlas': [], 'p-mercury': [] }

export const pendingCards = defineFixture({
  width: 980,
  setup: installApi,
  render: () => (
    <StewardDecisionsPane
      projects={PROJECTS}
      runs={RUNS}
      projectEvents={EVENTS}
      decisions={DECISIONS}
      onChanged={() => undefined}
    />
  )
})

export const pendingCardsExpanded = defineFixture({
  width: 980,
  setup: installApi,
  interact: async (frame) => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    const header = frame.querySelector('[data-steward-decision-key] button')
    if (header instanceof HTMLElement) {
      header.click()
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  },
  render: () => (
    <StewardDecisionsPane
      projects={PROJECTS}
      runs={RUNS}
      projectEvents={EVENTS}
      decisions={DECISIONS}
      onChanged={() => undefined}
    />
  )
})

export const nothingPending = defineFixture({
  width: 980,
  setup: installApi,
  render: () => (
    <StewardDecisionsPane
      projects={PROJECTS}
      runs={[]}
      projectEvents={EMPTY_PENDING}
      decisions={[]}
      onChanged={() => undefined}
    />
  )
})

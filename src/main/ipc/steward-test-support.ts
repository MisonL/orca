import { beforeEach, vi, type Mock } from 'vitest'
import type {
  StewardEvent,
  StewardProject,
  StewardProjectEvent,
  StewardRunSummary
} from '../steward/ledger/types'

/**
 * The IPC tests' shared harness: channels are collected by name, the ledger singleton is replaced per
 * test, the router handle is a mock, and the renderer push is observed through the mocked ui module.
 * Both `steward.test.ts` (M2) and `steward-m3.test.ts` (M3) run against this one double.
 */

const doubles = vi.hoisted(() => ({
  handleHandlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  getLedgerMock: vi.fn(),
  sendToTrustedUIRendererMock: vi.fn(),
  // The router handle is a module-level accessor (R11-6); the IPC layer only ever reads it.
  routerMock: vi.fn()
}))

export const handleHandlers = doubles.handleHandlers
export const getLedgerMock: Mock = doubles.getLedgerMock
export const sendToTrustedUIRendererMock: Mock = doubles.sendToTrustedUIRendererMock
export const routerMock: Mock = doubles.routerMock

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      doubles.handleHandlers.set(channel, handler)
    }
  }
}))

vi.mock('../steward/ledger/ledger-singleton', () => ({ getLedger: getLedgerMock }))
vi.mock('./ui', () => ({ sendToTrustedUIRenderer: sendToTrustedUIRendererMock }))
vi.mock('../steward/router/router-actions', () => ({ getRouterActions: routerMock }))

export const CHANNELS = [
  // M4 observer channels (§6.2/§6.4): the daemon-shape read, the forwarded answer, and §8.2's
  // forwarded pause/resume.
  'steward:remote:read',
  'steward:remote:answer',
  'steward:remote:control',
  'steward:listProjects',
  'steward:listProjectEvents',
  'steward:listRuns',
  'steward:getRun',
  'steward:setProjectPermission',
  'steward:addNote',
  'steward:setDecisionHandled',
  'steward:listDecisions',
  'steward:submitMessage',
  'steward:humanAction',
  'steward:listTasks',
  'steward:listOutcomes',
  'steward:listOutcomeRows',
  // §5.4: the timers read and the desktop-local create.
  'steward:listSchedules',
  'steward:createSchedule',
  // M5 §4.6/§4.7: the suggestions' list, their two lifecycle writes, the look status, the re-open.
  'steward:listSuggestions',
  'steward:dismissSuggestion',
  'steward:startSuggestion',
  // §4.10: the dismissed rows a person can read back.
  'steward:listDismissedSuggestions',
  'steward:lookStatus',
  'steward:clearLookAroundPause'
]

export function runSummary(overrides: Partial<StewardRunSummary> = {}): StewardRunSummary {
  return {
    id: 'run-1',
    taskId: 'task-1',
    agent: 'claude',
    agentCommand: '/usr/bin/claude',
    providerSessionId: 'provider-session-1',
    launchCommand: 'claude --dangerously-skip-permissions --model sonnet',
    agentArgs: '--dangerously-skip-permissions',
    agentEnv: { ANTHROPIC_API_KEY: 'sk-secret' },
    cwd: '/repo',
    environmentId: 'local',
    worktreeId: 'repo::/repo',
    ptyId: 'pty-1',
    state: 'running',
    startedAt: 1_000,
    endedAt: null,
    projectId: 'project-1',
    updatedAt: 2_000,
    handled: false,
    attemptOf: null,
    baseSha: null,
    ...overrides
  }
}

export function runEvent(overrides: Partial<StewardEvent> = {}): StewardEvent {
  return {
    id: 1,
    runId: 'run-1',
    kind: 'started',
    payload: '{"source":"launch"}',
    at: 1_500,
    ...overrides
  }
}

export function project(overrides: Partial<StewardProject> = {}): StewardProject {
  return {
    id: 'project-1',
    worktreeId: 'repo::/repo',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 900,
    ...overrides
  }
}

export function projectEvent(overrides: Partial<StewardProjectEvent> = {}): StewardProjectEvent {
  return {
    id: 10,
    projectId: 'project-1',
    kind: 'note',
    payload: '{"text":"remember the migration"}',
    at: 1_200,
    handled: false,
    runId: null,
    taskId: null,
    dedupeKey: null,
    ...overrides
  }
}

export function makeLedger(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    listProjects: vi.fn(() => []),
    listProjectEvents: vi.fn(() => []),
    listRuns: vi.fn(() => []),
    getRun: vi.fn(() => null),
    listEvents: vi.fn(() => []),
    getProject: vi.fn(() => null),
    setProjectPermission: vi.fn(),
    addProjectNote: vi.fn(),
    getProjectEvent: vi.fn(() => projectEvent()),
    setRunHandled: vi.fn(),
    setProjectEventHandled: vi.fn(),
    listDecisions: vi.fn(() => []),
    listTasks: vi.fn(() => []),
    getOutcome: vi.fn(() => null),
    getRunCost: vi.fn(() => null),
    reservationOf: vi.fn(() => null),
    budgetBasis: vi.fn(() => null),
    ...overrides
  }
}

export function handlerFor(channel: string): (event: unknown, ...args: unknown[]) => unknown {
  const handler = handleHandlers.get(channel)
  if (!handler) {
    throw new Error(`${channel} handler was not registered`)
  }
  return handler
}

export async function loadHandlers(): Promise<void> {
  vi.resetModules()
  handleHandlers.clear()
  const { registerStewardHandlers } = await import('./steward')
  registerStewardHandlers()
}

beforeEach(() => {
  getLedgerMock.mockReset()
  sendToTrustedUIRendererMock.mockReset()
  routerMock.mockReset()
  routerMock.mockReturnValue(null)
  handleHandlers.clear()
})

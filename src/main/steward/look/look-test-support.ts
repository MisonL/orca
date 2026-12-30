import {
  LOOK_AROUND_SOURCE,
  type RouterTrigger,
  type StewardRunOutcome
} from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import type { runLookPassOnce } from './look-pass'

/**
 * The fixtures both look-pass suites plant: one project, one look run, and a pass input whose host
 * answers every question with the least it can. Kept out of either test file because the awake-cap
 * suite and the report-close suite need the same shape, and a copy would be free to drift.
 */
export const NOW = new Date(2026, 11, 9, 12).getTime()
export const MINUTE = 60_000

export function project(store: LedgerStore): void {
  store.upsertProject({ id: 'p1', kind: 'git', worktreeId: '/w', permissionLevel: 'standard' })
}

export function run(
  store: LedgerStore,
  id: string,
  state: 'running' | 'finished' | 'failed' = 'finished',
  cwd = '/w'
): void {
  store.createTask({
    id: `task:${id}`,
    projectId: 'p1',
    goal: 'look',
    acceptance: '{}',
    source: LOOK_AROUND_SOURCE
  })
  store.startRun({
    id,
    taskId: `task:${id}`,
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd,
    environmentId: cwd
  })
  if (state !== 'running') {
    store.finishRun(id, state, Date.now())
  }
}

export function pending(store: LedgerStore, id: string): number {
  return store.claimTrigger({
    projectId: 'p1',
    taskId: `task:${id}`,
    runId: id,
    triggerId: `ending:${id}`,
    inputJson: '{}'
  }).id
}

export function outcome(
  store: LedgerStore,
  id: string,
  value: StewardRunOutcome['outcome'],
  decisionId = pending(store, id)
): void {
  store.settleAcceptance({
    decisionId,
    outcome: {
      runId: id,
      taskId: `task:${id}`,
      outcome: value,
      evidenceJson: '{}',
      decidedBy: 'auto',
      at: Date.now()
    }
  })
}

export function inputFor(
  store: LedgerStore,
  over: Partial<Parameters<typeof runLookPassOnce>[0]> = {}
): { input: Parameters<typeof runLookPassOnce>[0]; submitted: RouterTrigger[] } {
  const submitted: RouterTrigger[] = []
  const input: Parameters<typeof runLookPassOnce>[0] = {
    store,
    settings: () => ({ enabled: true }),
    now: Date.now,
    awakeSince: (wall) => Date.now() - wall,
    stopRun: async () => ({ stopped: true, ptyKilled: true }),
    submit: async (trigger) => {
      submitted.push(trigger)
    },
    ...over
  }
  return { input, submitted }
}

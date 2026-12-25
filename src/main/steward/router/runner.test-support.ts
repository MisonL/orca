import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { DispatchTaskInput } from '../dispatch/dispatch-plan'
import { BudgetRefusedError } from '../ledger/dispatch-budget-reservation'
import { OriginClaimTakenError } from '../ledger/dispatch-origin-claims'
import { openLedger, type LedgerStore } from '../ledger/store'
import { createRouterRunner, type RouterDeps } from './runner'
import type { DraftPlan } from './rules'
import { buildSnapshot } from './snapshot'

/**
 * The ledger, the runner and the seeds the router's end-to-end tests share. One description of the
 * doubles (the plan/acceptance sessions, the dispatch that starts a process, the terminal stop) so a
 * case in either test file cannot drift from the others. `state.store`, `dispatched` and `stopRun`
 * are live bindings: `makeRunner` replaces them and every importer sees the same ledger.
 */

export const NOW = 1_700_000_000_000

/** The mutable pieces one case sets up: `makeRunner` replaces them and the tests read them. */
export const state: {
  store: LedgerStore
  dispatched: DispatchTaskInput[]
  stopRun: (runId: string) => Promise<'stopped' | 'already-ended' | 'failed'>
} = {
  store: undefined as unknown as LedgerStore,
  dispatched: [],
  stopRun: async () => 'stopped' as const
}

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

afterEach(() => {
  for (const ledger of openStores.splice(0)) {
    try {
      ledger.close()
    } catch {
      // Already closed by the case.
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/** A router submit that accepts everything, for tests that wire the watchdog's re-ask without
 * asserting on it. A case that does assert on the re-ask builds a spy of its own. */
export const stubRouterSubmit = async (): Promise<unknown> => ({
  handled: true,
  decisionId: 0,
  reason: 'submitted'
})

export function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

/** A fresh ledger on its own file: the seeding helpers and the runner share one connection. */
export function makeStore(): LedgerStore {
  const ledger = openLedger(join(temporaryDirectory('steward-runner-'), 'ledger.db'))
  openStores.push(ledger)
  return ledger
}

export const draft = (over: Partial<DraftPlan> = {}): DraftPlan => ({
  goal: 'fix the build',
  acceptance: { criteria: ['pnpm test passes'], readonly: false },
  agent: 'claude',
  ...over
})

export const msg = (id: string, over: { text?: string } = {}): RouterTrigger => ({
  kind: 'message',
  id,
  projectId: 'p1',
  text: over.text ?? 'fix the build'
})

export const tick = (minute: number): RouterTrigger => ({
  kind: 'tick',
  id: `tick:p1:${minute}`,
  projectId: 'p1',
  now: NOW + minute * 60_000
})

export function seedProject(
  permissionLevel: 'standard' | 'restricted' | 'full' = 'standard'
): void {
  state.store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel })
}

/** The project's one task, counted as if its first attempt already ran (`attemptCount` 1). */
export function seedTask(target: LedgerStore, attemptCount = 1): void {
  target.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
  if (target.listTasks().every((task) => task.projectId !== 'p1')) {
    target.createTask({
      id: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptance: 'pnpm test passes',
      attemptCount,
      acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false })
    })
  }
}

/**
 * A running run and one `t0` event, which is what a stall scan reads as "last progress". The run is
 * started as of `lastEventAt`, so a scan judged at `NOW` sees exactly the silence the case seeded —
 * `startRun` otherwise stamps the real clock and a run seeded as "two hours silent" would read as
 * started a moment ago.
 */
export function seedRunningRun(
  target: LedgerStore,
  input: { runId: string; taskId: string; lastEventAt: number }
): void {
  seedTask(target, 1)
  const realNow = Date.now
  Date.now = () => input.lastEventAt
  try {
    startRunAs(target, input)
  } finally {
    Date.now = realNow
  }
  target.appendEvent({ runId: input.runId, kind: 'prompt', payload: '{}', at: input.lastEventAt })
}

function startRunAs(
  target: LedgerStore,
  input: { runId: string; taskId: string; lastEventAt: number }
): void {
  target.startRun({
    id: input.runId,
    taskId: input.taskId,
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/w',
    environmentId: '/w',
    ptyId: 'pty-1',
    worktreeId: '/w'
  })
}

/** `n` runs started today, one per id: only the budget counts them, and only ones that got a terminal. */
export function seedRunsToday(target: LedgerStore, count: number): void {
  seedTask(target, 1)
  for (let index = 0; index < count; index += 1) {
    target.startRun({
      id: `today-${String(index)}`,
      taskId: 't1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w',
      ptyId: `pty-today-${String(index)}`
    })
  }
}

export function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
}

/**
 * The instant a judgement reads the ledger at: the trigger's own clock when it carries one (a tick
 * does), `NOW` otherwise. A retry time is compared against this instant, so a case that queues a
 * retry for "when the pause ends" only sees it due once a tick reads a clock past it.
 */
function nowOf(trigger: RouterTrigger): number {
  return trigger.kind === 'tick' ? trigger.now : NOW
}

export const makeRunner = (over: Partial<RouterDeps> = {}) => {
  state.store = makeStore()
  state.dispatched = []
  state.stopRun = vi.fn(async () => 'stopped' as const)
  return createRouterRunner({
    store: state.store,
    snapshot: (trigger) => buildSnapshot(state.store, trigger, nowOf(trigger)),
    // An empty message drafts a plan with nothing observable in it: that is why it needs a person.
    draftPlan: async (trigger) =>
      trigger.kind === 'message' && trigger.text === ''
        ? draft({ acceptance: { criteria: [], readonly: false } })
        : draft(),
    acceptance: async (_run, evidence, required) => ({
      verdict: 'accept',
      criteria: required.map((criterion) => ({
        criterion,
        met: true,
        evidenceRef: evidence.commandEvents[0]?.id ?? null
      }))
    }),
    dispatch: async (input) => {
      state.dispatched.push(input)
      // The real dispatch claims the day's budget and the external object inside `beginAttemptRun`'s
      // transaction; the double must refuse the same ways, or a case about either gate would pass
      // here and fail live.
      let runId: string
      try {
        ;({ runId } = state.store.beginAttemptRun({
          decisionId: input.decisionId,
          taskId: input.taskId,
          projectId: 'p1',
          goal: input.goal,
          acceptanceJson: JSON.stringify(input.acceptance),
          attemptOf: input.attemptOf ?? null,
          worktreeId: input.worktreeId,
          cwd: input.cwd,
          // The real dispatch records the base SHA the same way (`dispatch-task.ts`): evidence is
          // judged against it, so a case about settlement needs it written here too.
          baseSha: input.baseSha ?? null,
          agentArgs: '',
          agentEnv: '{}',
          launchCommand: 'claude',
          ...(input.budget === undefined ? {} : { budget: input.budget }),
          ...(input.originKey === undefined ? {} : { originKey: input.originKey }),
          // The real dispatch forwards the task's provenance the same way (`dispatch-task.ts`): the
          // double must record it, or a case about look identity would pass here and fail live.
          ...(input.taskSource === undefined ? {} : { taskSource: input.taskSource })
        }))
      } catch (error) {
        if (error instanceof BudgetRefusedError) {
          return {
            refused: 'budget' as const,
            budget: { scope: error.scope, spentUsd: error.spentUsd, capUsd: error.capUsd }
          }
        }
        if (error instanceof OriginClaimTakenError) {
          return { merged: true as const, originKey: error.originKey }
        }
        throw error
      }
      state.store.attachLaunchPty(runId, 'pty-9')
      return {
        ok: true,
        runId,
        ptyId: 'pty-9',
        permission: { requested: input.permission, effective: 'default', enforced: false }
      }
    },
    stopRun: state.stopRun,
    ...over
  })
}

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { stewardReportPath, type DispatchTaskInput } from '../dispatch/dispatch-plan'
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

/** A running run and one `t0` event, which is what a stall scan reads as "last progress". */
export function seedRunningRun(
  target: LedgerStore,
  input: { runId: string; taskId: string; lastEventAt: number }
): void {
  seedTask(target, 1)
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
  target.appendEvent({ runId: input.runId, kind: 'prompt', payload: '{}', at: input.lastEventAt })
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
 * A run whose exit is provable is an ended row; `signaled`/`unknown` leave it in flight, exactly as
 * M1 does. Neither writes a report, so the judge rejects it.
 */
export function seedEndedRun(runId: string, cause: string | null): void {
  // A trigger may be delivered twice in one test; the row is a fixture, so seeding it is idempotent.
  if (state.store.getRun(runId) !== null) {
    return
  }
  seedTask(state.store, 1)
  state.store.startRun({
    id: runId,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/w',
    environmentId: '/w',
    ptyId: 'pty-1',
    worktreeId: '/w'
  })
  state.store.appendEvent({ runId, kind: 'prompt', payload: '{}', at: NOW })
  if (cause === 'exited' || cause === 'operator_close') {
    state.store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
  }
}

/**
 * An ended run whose evidence is acceptable: a real repository with one committed change, one
 * `command` event and a report file naming this run. This is the only seed that can pass the judge;
 * `reportCommands` overrides what the report claims, which is how a refusal is seeded.
 */
export function seedPassingRun(
  runId: string,
  reportCommands: { command: string; exitCode: number }[] = [{ command: 'pnpm test', exitCode: 0 }]
): void {
  seedTask(state.store, 1)
  const repo = temporaryDirectory('steward-runner-repo-')
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'steward@example.test'])
  git(repo, ['config', 'user.name', 'Steward Test'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(repo, 'seed.ts'), '0\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'seed'])
  state.store.startRun({
    id: runId,
    taskId: 't1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: repo,
    environmentId: repo,
    ptyId: 'pty-1',
    worktreeId: '/w',
    baseSha: git(repo, ['rev-parse', 'HEAD'])
  })
  mkdirSync(dirname(join(repo, 'src/a.ts')), { recursive: true })
  writeFileSync(join(repo, 'src/a.ts'), '1\n')
  git(repo, ['add', 'src/a.ts'])
  git(repo, ['commit', '-q', '-m', 'work'])
  state.store.appendEvent({
    runId,
    kind: 'command',
    payload: JSON.stringify({ command: 'pnpm test', exitCode: 0 }),
    at: NOW
  })
  const reportPath = stewardReportPath(repo, runId)
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(
    reportPath,
    JSON.stringify({
      runId,
      summary: 'done',
      commands: reportCommands,
      risks: ''
    })
  )
  state.store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
}

/** The trigger for a run that ended, seeding the row (and the evidence) its shape implies. */
export function runEnded(
  runId = 'r1',
  over: { cause?: string | null; exitCode?: number | null; passing?: boolean } = {}
): RouterTrigger {
  const cause = over.cause === undefined ? 'exited' : over.cause
  const exitCode = over.exitCode === undefined ? 0 : over.exitCode
  if (over.passing === true) {
    seedPassingRun(runId)
  } else {
    seedEndedRun(runId, cause)
  }
  return {
    kind: 'run-ended',
    id: `run:${runId}:inc1:${exitCode === null ? `cause:${cause ?? 'unknown'}` : `exit:${String(exitCode)}`}`,
    projectId: 'p1',
    runId,
    cause,
    exitCode
  }
}

/**
 * A card waiting for a person, plus the decision it belongs to. The card is addressed the way
 * `answerPending` records it — `event:<id>` — because that id is the only stable name a project event
 * row has.
 */
export function seedCard(input: {
  runId: string
  kind: 'evidence-passed' | 'router-error' | 'interrupted'
}): {
  eventId: number
  decisionId: number
} {
  const claim = state.store.claimTrigger({
    projectId: 'p1',
    taskId: 't1',
    runId: input.runId,
    triggerId: `seed-card:${input.kind}:${input.runId}`,
    inputJson: '{}'
  })
  state.store.settleDecision(claim.id, {
    rule: 'escalate-ambiguous',
    verdictKind: 'escalate',
    reason: 'a seeded card',
    producedJson: null,
    snapshotJson: '{}',
    snapshotDigest: 'seeded',
    ruleVersion: 1
  })
  const key =
    input.kind === 'evidence-passed'
      ? `evidence:${input.runId}`
      : input.kind === 'interrupted'
        ? `interrupted:${input.runId}`
        : `failure:${input.runId}`
  state.store.appendProjectEventOnce({
    projectId: 'p1',
    kind: input.kind,
    dedupeKey: key,
    runId: input.runId,
    taskId: 't1',
    payload: JSON.stringify({ detail: 'a seeded card' })
  })
  const card = state.store.listProjectEvents('p1').find((event) => event.dedupeKey === key)
  if (card === undefined) {
    throw new Error('the seeded card is missing')
  }
  return { eventId: card.id, decisionId: claim.id }
}

export const makeRunner = (over: Partial<RouterDeps> = {}) => {
  state.store = makeStore()
  state.dispatched = []
  state.stopRun = vi.fn(async () => 'stopped' as const)
  return createRouterRunner({
    store: state.store,
    snapshot: (trigger) => buildSnapshot(state.store, trigger, NOW),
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
      const { runId } = state.store.beginAttemptRun({
        decisionId: input.decisionId,
        taskId: input.taskId,
        projectId: 'p1',
        goal: input.goal,
        acceptanceJson: JSON.stringify(input.acceptance),
        attemptOf: input.attemptOf ?? null,
        worktreeId: input.worktreeId,
        cwd: input.cwd,
        agentArgs: '',
        agentEnv: '{}',
        launchCommand: 'claude'
      })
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

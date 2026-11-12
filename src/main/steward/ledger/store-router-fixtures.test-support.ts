import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import type { StewardRunOutcome } from '../../../shared/steward-m3-types'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedgerDatabase } from './open-ledger'
import { openLedger, ledgerStoreOn, type LedgerStore } from './store'

/**
 * Fixtures shared by the M3 store tests (`store-router-decisions`, `dispatch`, `outcomes`): an
 * in-memory store, a file store whose tables a second connection can seed, and the claim/dispatch
 * calls the cases are written against. Importing this registers the per-file `afterEach` cleanup.
 */

export type Store = LedgerStore
export type SettleInput = Parameters<Store['settleDecision']>[1]

const temporaryDirectories: string[] = []
const openStores: Store[] = []

export const makeStore = (): Store => ledgerStoreOn(openLedgerDatabase(':memory:'))

/** A file ledger: seeding through a second connection needs a file, since `:memory:` is per-connection. */
export function freshFileLedger(): { store: Store; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'steward-router-'))
  temporaryDirectories.push(directory)
  const path = join(directory, 'ledger.db')
  const store = openLedger(path)
  openStores.push(store)
  return { store, path }
}

export const claim = (s: Store, triggerId = 'm1') =>
  s.claimTrigger({ projectId: 'p1', taskId: null, runId: null, triggerId, inputJson: '{}' })

export const begin = (s: Store, decisionId = 1) =>
  s.beginAttemptRun({
    decisionId,
    taskId: 't1',
    projectId: 'p1',
    goal: 'g',
    acceptanceJson: '{}',
    attemptOf: null,
    worktreeId: 'w1',
    cwd: '/w',
    agentArgs: '',
    agentEnv: '{}',
    launchCommand: 'claude'
  })

export const OUTCOME = (outcome: string): StewardRunOutcome => ({
  runId: 'r1',
  taskId: 't1',
  outcome: outcome as StewardRunOutcome['outcome'],
  evidenceJson: '{}',
  decidedBy: 'human:accept-output',
  at: 1
})

/** A real run with a known id: `startRun` takes one, so a fixture's `r1` can be a run that exists. */
export function seedRun(s: Store, runId = 'r1', taskId = 't1'): string {
  const { run } = s.startRun({
    id: runId,
    taskId,
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    cwd: '/w',
    environmentId: '/w'
  })
  return run.id
}

/** One outcome row through a second connection: `settleAcceptance` may not conclude these (S1). */
export function seedOutcome(
  path: string,
  row: { runId: string; taskId: string; outcome: string; at?: number }
): void {
  const db = new SyncDatabase(path)
  try {
    db.prepare(
      "INSERT INTO steward_run_outcomes (runId, taskId, outcome, evidenceJson, decidedBy, at) VALUES (?, ?, ?, '{}', 'auto', ?)"
    ).run(row.runId, row.taskId, row.outcome, row.at ?? 1)
  } finally {
    db.close()
  }
}

/**
 * Run rows through a second connection. Each run gets its own task `task-<runId>` in `project`, so
 * `countRunsSince(since, project)` can be exercised; `startedAt` is pinned because no write method
 * takes a start time. A `pty_id` is set because the budget only counts runs that got a terminal.
 */
export function seedRuns(path: string, runs: { id: string; project: string; at: number }[]): void {
  const db = new SyncDatabase(path)
  try {
    const task = db.prepare(
      "INSERT INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt) VALUES (?, ?, 'g', '', 'running', 0)"
    )
    const run = db.prepare(
      "INSERT INTO steward_runs (id, taskId, agent, launchCommand, cwd, environmentId, state, startedAt, pty_id) VALUES (?, ?, 'claude', 'claude', '/w', '/w', 'running', ?, ?)"
    )
    for (const row of runs) {
      task.run(`task-${row.id}`, row.project)
      run.run(row.id, `task-${row.id}`, row.at, `pty-${row.id}`)
    }
  } finally {
    db.close()
  }
}

/** A settle input that is valid except for what the caller overrides. */
export function settle0(over: Partial<SettleInput> = {}): SettleInput {
  return {
    rule: 'wait',
    verdictKind: 'wait',
    reason: '',
    producedJson: null,
    snapshotJson: '{}',
    snapshotDigest: 'd',
    ruleVersion: 1,
    ...over
  }
}

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed by the test
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

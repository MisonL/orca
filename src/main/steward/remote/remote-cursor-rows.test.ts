/**
 * The incremental cursor covers projects and tasks themselves (M4 §6.4): a project whose permission
 * or pause changed, and a task whose attempt count changed, are rewritten in place and carried no
 * `updatedAt` of their own before v11 — so a client that had already seen the row was never told it
 * changed again.
 *
 * Each case is a cursor round-trip: read once, write through the ledger's own API, read again with
 * the cursor the first read handed back. Before the v11 column the second read is empty, because the
 * projection borrowed `createdAt` (never moves) or a run's stamps (a second attempt does not move it
 * for the task row).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { ledgerStoreOn, type LedgerStore } from '../ledger/store'
import type { refKeyOf } from '../ledger/store-remote-refs'
import { remoteOutcomes, remoteProjects } from './remote-projection'

const directories: string[] = []
const stores: LedgerStore[] = []

function store(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-remote-cursor-'))
  directories.push(directory)
  const opened = ledgerStoreOn(openLedgerDatabase(join(directory, 'ledger.db')))
  stores.push(opened)
  return opened
}

afterEach(() => {
  for (const opened of stores.splice(0)) {
    try {
      opened.close()
    } catch {
      // already closed
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function dbOf(ledger: LedgerStore): Parameters<typeof refKeyOf>[0] {
  return (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
}

function seedProject(ledger: LedgerStore): void {
  ledger.upsertProject({
    id: 'project-1',
    worktreeId: 'repo::/repo',
    kind: 'git',
    permissionLevel: 'standard'
  })
}

describe('an incremental read of projects', () => {
  it('re-delivers a project whose permission changed after the cursor', () => {
    const ledger = store()
    seedProject(ledger)
    const first = remoteProjects(dbOf(ledger), {}, 10)
    expect(first.rows).toHaveLength(1)
    ledger.setProjectPermission('project-1', 'restricted', 20)
    // Mutation: keep borrowing `createdAt` as the cursor → `sinceAt` is past it and this is empty,
    // so a client never learns the permission was tightened.
    const changed = remoteProjects(dbOf(ledger), { sinceAt: first.ledgerMaxUpdatedAt }, 10)
    expect(changed.rows).toHaveLength(1)
    expect(changed.rows[0]?.permissionLevel).toBe('restricted')
    expect(changed.ledgerMaxUpdatedAt).toBeGreaterThan(first.ledgerMaxUpdatedAt)
  })

  it('re-delivers a project paused after the cursor', () => {
    const ledger = store()
    seedProject(ledger)
    const first = remoteProjects(dbOf(ledger), {}, 10)
    ledger.setProjectAutoPauseUntil('project-1', 9_000, 'paused')
    // Mutation: same borrowing → a project paused by the router's escalation stays invisible to a
    // client that already read it.
    const paused = remoteProjects(dbOf(ledger), { sinceAt: first.ledgerMaxUpdatedAt }, 10)
    expect(paused.rows).toHaveLength(1)
    expect(paused.rows[0]?.autoPaused).toBe(true)
  })
})

describe('an incremental read of outcomes', () => {
  it('re-delivers a task whose attempt count changed after the cursor', () => {
    const ledger = store()
    seedProject(ledger)
    ledger.createTask({ id: 'task-1', projectId: 'project-1', goal: 'ship it', acceptance: 't' })
    ledger.startRun({
      id: 'run-1',
      taskId: 'task-1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      agentArgs: '',
      cwd: '/repo',
      environmentId: '/repo',
      ptyId: 'pty-1',
      worktreeId: 'repo::/repo'
    })
    const first = remoteOutcomes(dbOf(ledger), {}, 10)
    expect(first.rows.filter((row) => row.kind === 'task')).toHaveLength(1)
    // A retry: the router's own write path increments the count. The run it inserts is a real row
    // too, so this is also the case where the task's stamp and a run's stamp must not be confused.
    ledger.claimTrigger({
      projectId: 'project-1',
      taskId: 'task-1',
      runId: null,
      triggerId: 'retry-1',
      inputJson: '{}'
    })
    ledger.beginAttemptRun({
      decisionId: 1,
      taskId: 'task-1',
      projectId: 'project-1',
      goal: 'ship it',
      acceptanceJson: '{}',
      attemptOf: 'run-1',
      worktreeId: 'repo::/repo',
      cwd: '/repo',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })
    // Mutation: keep the task's cursor on its runs' stamps (`endedAt`/`startedAt`) → the fresh run
    // may be newer than them, but the task row itself never re-delivers, so a client loses the
    // change that matters (attempt 2 of 3) even though it sometimes sees the new run.
    const second = remoteOutcomes(dbOf(ledger), { sinceAt: first.ledgerMaxUpdatedAt }, 10)
    const tasks = second.rows.filter((row) => row.kind === 'task')
    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.ref).toBe('task-task-1')
  })

  it('stamps a direct attempt-count write too, so no caller can move a task silently', () => {
    const ledger = store()
    seedProject(ledger)
    ledger.createTask({ id: 'task-1', projectId: 'project-1', goal: 'ship it', acceptance: 't' })
    ledger.startRun({
      id: 'run-1',
      taskId: 'task-1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      agentArgs: '',
      cwd: '/repo',
      environmentId: '/repo',
      ptyId: 'pty-1',
      worktreeId: 'repo::/repo'
    })
    const first = remoteOutcomes(dbOf(ledger), {}, 10)
    ledger.setTaskAttemptCount('task-1', 2)
    // Mutation: write the count without the stamp → the row is changed and the client is not told.
    const second = remoteOutcomes(dbOf(ledger), { sinceAt: first.ledgerMaxUpdatedAt }, 10)
    expect(second.rows.filter((row) => row.kind === 'task')).toHaveLength(1)
  })
})

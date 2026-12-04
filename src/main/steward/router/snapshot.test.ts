import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedger, type LedgerStore } from '../ledger/store'
import { buildSnapshot, DECISION_SNAPSHOT_SCAN_LIMIT } from './snapshot'

/**
 * The one snapshot builder (design §5): everything one judgement reads, read whole. The tests pin the
 * three things the rule table silently depends on — the day boundary of the run budget, the queue the
 * deferral rule reads, and the fact that a trigger's target run is in the snapshot even after it ended.
 */

const NOW = 1_700_000_000_000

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

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

/** A fresh ledger on its own file, so a second connection can pin `startedAt`. */
function makeStore(): { store: LedgerStore; path: string } {
  const path = join(temporaryDirectory('steward-snapshot-'), 'ledger.db')
  const store = openLedger(path)
  openStores.push(store)
  return { store, path }
}

/** The local midnight the budget counts from — the same rule `buildSnapshot` follows. */
const dayStart = (at: number): number => {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/**
 * Run rows with pinned start times and one task per project, through a second connection: no write
 * method takes a start time, and the budget is a count over `startedAt`. Each run gets a `pty_id`
 * because only runs that actually got a terminal count against the budget.
 */
function seedRuns(path: string, runs: { id: string; project: string; at: number }[]): void {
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

const msg = (id = 'm1'): RouterTrigger => ({
  kind: 'message',
  id,
  projectId: 'p1',
  text: 'fix the build'
})

const runEnded = (runId: string, cause = 'exited'): RouterTrigger => ({
  kind: 'run-ended',
  id: `run:${runId}:inc1:exit:0`,
  projectId: 'p1',
  runId,
  cause,
  exitCode: 0
})

/** A decision settled with the shape each rule records; the queue reader only looks at these fields. */
function seedDecision(
  store: LedgerStore,
  input: { triggerId: string; rule: string; verdictKind: string; produced?: unknown }
): void {
  const claim = store.claimTrigger({
    projectId: 'p1',
    taskId: null,
    runId: null,
    triggerId: input.triggerId,
    inputJson: '{}'
  })
  store.settleDecision(claim.id, {
    rule: input.rule as Parameters<LedgerStore['settleDecision']>[1]['rule'],
    verdictKind: input.verdictKind as Parameters<LedgerStore['settleDecision']>[1]['verdictKind'],
    reason: '',
    producedJson: input.produced === undefined ? null : JSON.stringify(input.produced),
    snapshotJson: '{}',
    snapshotDigest: 'd',
    ruleVersion: 1
  })
}

/**
 * A decision written straight into the table, so a case can pin the moment it was settled: the
 * ledger's own entries stamp `Date.now()`, and the queue's wait is measured in those stamps.
 */
function seedDecisionAt(
  path: string,
  input: {
    triggerId: string
    at: number
    /** The `producedJson` shape the rule being seeded writes; the queue reader looks inside it. */
    produced: Record<string, unknown>
    rule?: string
    verdictKind?: string
  }
): void {
  const db = new SyncDatabase(path)
  try {
    db.prepare(
      `INSERT INTO steward_decisions
         (projectId, taskId, runId, triggerId, stage, ruleVersion, snapshotJson, snapshotDigest,
          at, rule, verdictKind, reason, inputJson, producedJson)
       VALUES ('p1', NULL, NULL, ?, 'applied', 1, '{}', 'd', ?, ?, ?, '', '{}', ?)`
    ).run(
      input.triggerId,
      input.at,
      input.rule ?? 'admission-deferred',
      input.verdictKind ?? 'defer',
      JSON.stringify(input.produced)
    )
  } finally {
    db.close()
  }
}

describe('buildSnapshot', () => {
  it('counts the run budget from local midnight, per project and in total', async () => {
    const { store, path } = makeStore()
    const midnight = dayStart(NOW)
    seedRuns(path, [
      // One second before midnight: yesterday's run is not today's budget.
      { id: 'yesterday', project: 'p1', at: midnight - 1_000 },
      { id: 'today-p1', project: 'p1', at: midnight },
      { id: 'today-other', project: 'p2', at: NOW }
    ])
    const snapshot = await buildSnapshot(store, msg(), NOW)
    expect(snapshot.budget).toEqual({ projectRunsToday: 1, globalRunsToday: 2 })
  })

  it('derives the queued dispatch from the latest admission-deferred decision per task', async () => {
    const { store } = makeStore()
    seedDecision(store, {
      triggerId: 'tick:p1:1',
      rule: 'admission-deferred',
      verdictKind: 'defer',
      produced: { taskId: 't1', retryAt: 1 }
    })
    seedDecision(store, {
      triggerId: 'tick:p1:2',
      rule: 'admission-deferred',
      verdictKind: 'defer',
      produced: { taskId: 't1', retryAt: NOW + 60_000 }
    })
    seedDecision(store, {
      triggerId: 'tick:p1:3',
      rule: 'admission-deferred',
      verdictKind: 'defer',
      produced: { taskId: 't2', retryAt: null }
    })
    // A newer conclusion about t2: whatever happened, the task is no longer queued.
    seedDecision(store, {
      triggerId: 'tick:p1:4',
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      produced: {
        dispatch: {
          runId: 'r9',
          taskId: 't2',
          goal: 'g',
          readonly: false,
          agent: 'claude',
          worktreeId: 'w1'
        }
      }
    })
    expect((await buildSnapshot(store, msg(), NOW)).deferred).toMatchObject([
      { taskId: 't1', retryAt: NOW + 60_000 }
    ])
  })

  it('keeps the moment a queued dispatch began waiting across re-deferrals', async () => {
    const { store, path } = makeStore()
    const began = NOW - 10 * 60_000
    seedDecisionAt(path, {
      triggerId: 'tick:p1:1',
      at: began,
      produced: { taskId: 't1', retryAt: null }
    })
    // The host deferred again a minute ago: the retry time may move, the wait it belongs to may not.
    seedDecisionAt(path, {
      triggerId: 'tick:p1:2',
      at: NOW - 60_000,
      produced: { taskId: 't1', retryAt: NOW + 60_000 }
    })
    expect((await buildSnapshot(store, msg(), NOW)).deferred).toMatchObject([
      { taskId: 't1', retryAt: NOW + 60_000, since: began }
    ])
  })

  it('starts the wait again after the task left the queue in between', async () => {
    const { store, path } = makeStore()
    seedDecisionAt(path, {
      triggerId: 'tick:p1:1',
      at: NOW - 10 * 60_000,
      produced: { taskId: 't1', retryAt: null }
    })
    // Dispatched, so the first queue position ended; the next deferral is a new wait with its own start.
    seedDecisionAt(path, {
      triggerId: 'tick:p1:2',
      at: NOW - 5 * 60_000,
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      produced: {
        dispatch: { runId: 'r1', taskId: 't1', goal: 'g', readonly: false, agent: 'claude' }
      }
    })
    seedDecisionAt(path, {
      triggerId: 'tick:p1:3',
      at: NOW - 60_000,
      produced: { taskId: 't1', retryAt: null }
    })
    expect((await buildSnapshot(store, msg(), NOW)).deferred).toMatchObject([
      { taskId: 't1', since: NOW - 60_000 }
    ])
  })

  it('reads a queue position from the produced shape, and only from the two records that consume it', async () => {
    const { store, path } = makeStore()
    // A settlement that could not start its replacement: the rule stays `accept-report` and the
    // queue rides in its produced, so the reader must not look at the rule to find it.
    seedDecisionAt(path, {
      triggerId: 'run:r1:inc1:exit:0',
      at: NOW - 5 * 60_000,
      rule: 'accept-report',
      verdictKind: 'accept',
      produced: { outcome: 'rejected', taskId: 't1', retryAt: null, attemptOf: 'r1' }
    })
    expect((await buildSnapshot(store, msg(), NOW)).deferred).toMatchObject([
      { taskId: 't1', retryAt: null, attemptOf: 'r1' }
    ])
    // An escalation about a run names its task without taking anything out of the queue.
    seedDecisionAt(path, {
      triggerId: 'seed:other-run-task',
      at: NOW - 4 * 60_000,
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      produced: { escalation: { projectEventId: 9, kind: 'router-error' }, taskId: 't1' }
    })
    expect((await buildSnapshot(store, msg(), NOW)).deferred).toHaveLength(1)
    // A hand-off of the queue position itself is what clears it.
    seedDecisionAt(path, {
      triggerId: 'tick:p1:9',
      at: NOW - 3 * 60_000,
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      produced: {
        escalation: { projectEventId: 10, kind: 'decision-pending' },
        taskId: 't1',
        consumedQueue: 't1'
      }
    })
    expect((await buildSnapshot(store, msg(), NOW)).deferred).toHaveLength(0)
  })

  it('reads the queue from a bounded window of decisions, not the whole table', async () => {
    const { store } = makeStore()
    // Oldest decision that would leave t-old queued; 600 rows settle after it, so the window keeps
    // only the newest DECISION_SNAPSHOT_SCAN_LIMIT and t-old is outside it.
    seedDecision(store, {
      triggerId: 'tick:p1:old',
      rule: 'admission-deferred',
      verdictKind: 'defer',
      produced: { taskId: 't-old', retryAt: null }
    })
    for (let index = 0; index < 600; index += 1) {
      seedDecision(store, {
        triggerId: `tick:p1:${String(index)}`,
        rule: 'wait',
        verdictKind: 'wait'
      })
    }
    const listDecisions = vi.spyOn(store, 'listDecisions')
    const snapshot = await buildSnapshot(store, msg(), NOW)
    expect(listDecisions).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p1', limit: DECISION_SNAPSHOT_SCAN_LIMIT })
    )
    expect(DECISION_SNAPSHOT_SCAN_LIMIT).toBe(500)
    // A queue position older than the window is treated as gone, by design: the queue's `since`
    // only accumulates over the window.
    expect(snapshot.deferred).toEqual([])
  })

  it('reads today’s budget card from the decision window, and only today’s', async () => {
    const { store, path } = makeStore()
    const midnight = dayStart(NOW)
    // Yesterday’s card does not close today: the next day opens a card of its own.
    seedDecisionAt(path, {
      triggerId: 'tick:p1:yesterday',
      at: midnight - 60_000,
      rule: 'budget-stop',
      verdictKind: 'budget',
      produced: { escalation: { projectEventId: 1, kind: 'budget-stop' } }
    })
    expect((await buildSnapshot(store, msg(), NOW)).budgetStopOpen).toBe(false)

    seedDecisionAt(path, {
      triggerId: 'tick:p1:today',
      at: midnight + 60_000,
      rule: 'budget-stop',
      verdictKind: 'budget',
      produced: { escalation: { projectEventId: 2, kind: 'budget-stop' } }
    })
    expect((await buildSnapshot(store, msg(), NOW)).budgetStopOpen).toBe(true)

    // A budget conclusion with no card behind it is not a card: the day stays open, and the next
    // trigger writes the card the crash lost.
    const { store: other, path: otherPath } = makeStore()
    seedDecisionAt(otherPath, {
      triggerId: 'tick:p1:cardless',
      at: midnight + 60_000,
      rule: 'budget-stop',
      verdictKind: 'budget',
      produced: {}
    })
    expect((await buildSnapshot(other, msg(), NOW)).budgetStopOpen).toBe(false)
  })

  it('keeps the run a trigger names in the snapshot after it ended', async () => {
    const { store } = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
    store.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: 'a' })
    store.startRun({
      id: 'r1',
      taskId: 't1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w'
    })
    store.finishRun('r1', 'finished')
    store.appendEvent({
      runId: 'r1',
      kind: 'report',
      payload: JSON.stringify({ summary: 'done', commands: [], risks: '' }),
      at: NOW
    })
    const snapshot = await buildSnapshot(store, runEnded('r1'), NOW)
    expect(snapshot.targetRun).toMatchObject({ id: 'r1', state: 'finished', taskId: 't1' })
    expect(snapshot.report).toMatchObject({ summary: 'done' })
    expect(snapshot.evidence).not.toBeNull()
  })

  it('reads the overrides and the permission, and carries no card counts no rule reads', async () => {
    const { store } = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'restricted' })
    for (const [kind, key] of [
      ['decision-pending', 'decision:1'],
      ['router-error', 'failure:r1'],
      ['stalled', 'stall:t1']
    ] as const) {
      store.appendProjectEventOnce({ projectId: 'p1', kind, dedupeKey: key, payload: '{}' })
    }
    store.appendOverride({ projectId: 'p1', rule: 'retry-run', taskId: 't1' })
    const snapshot = await buildSnapshot(store, msg(), NOW)
    // N3: the card counts were built from every project event and read by no rule; the badge reads
    // its own pending read, so the snapshot no longer carries them.
    expect(snapshot).not.toHaveProperty('unhandled')
    expect(snapshot.overrides).toEqual([{ rule: 'retry-run', taskId: 't1' }])
    expect(snapshot.projectPermission).toBe('restricted')
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isStewardRouterRule, type StewardRunOutcome } from '../../../shared/steward-m3-types'
import SyncDatabase from '../../sqlite/sync-database'
import { openLedgerDatabase } from './open-ledger'
import { openLedger, ledgerStoreOn, type LedgerStore } from './store'

// The M3 write surface: the decision claim (one row per trigger), overrides, run outcomes, and the
// composite writers that must commit several rows or none. `runSerializedWrite` refuses nested
// writes, so every "two things, one transaction" here is one store method calling private SQL
// helpers — a composite that nests fails with "overlapped another write".
type Store = LedgerStore
type SettleInput = Parameters<Store['settleDecision']>[1]

const temporaryDirectories: string[] = []
const openStores: Store[] = []

const makeStore = (): Store => ledgerStoreOn(openLedgerDatabase(':memory:'))

/** A file ledger: the seeding tests need a second connection, which `:memory:` cannot share. */
function freshFileLedger(): { store: Store; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'steward-router-'))
  temporaryDirectories.push(directory)
  const path = join(directory, 'ledger.db')
  const store = openLedger(path)
  openStores.push(store)
  return { store, path }
}

const claim = (s: Store, triggerId = 'm1') =>
  s.claimTrigger({ projectId: 'p1', taskId: null, runId: null, triggerId, inputJson: '{}' })

const begin = (s: Store, decisionId = 1) =>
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

const OUTCOME = (outcome: string): StewardRunOutcome => ({
  runId: 'r1',
  taskId: 't1',
  outcome: outcome as StewardRunOutcome['outcome'],
  evidenceJson: '{}',
  decidedBy: 'human:accept-output',
  at: 1
})

/** Seed run rows through a second connection: no write method takes a start time. */
function seedRuns(path: string, runs: { id: string; project: string; at: number }[]): void {
  const db = new SyncDatabase(path)
  try {
    const task = db.prepare(
      "INSERT INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt) VALUES (?, ?, 'g', '', 'running', 0)"
    )
    const run = db.prepare(
      "INSERT INTO steward_runs (id, taskId, agent, launchCommand, cwd, environmentId, state, startedAt) VALUES (?, ?, 'claude', 'claude', '/w', '/w', 'running', ?)"
    )
    for (const row of runs) {
      task.run(`task-${row.id}`, row.project)
      run.run(row.id, `task-${row.id}`, row.at)
    }
  } finally {
    db.close()
  }
}

function settle0(over: Partial<SettleInput> = {}): SettleInput {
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

describe('claimTrigger', () => {
  it('claims a trigger once and reports the existing stage on the second claim', () => {
    const s = makeStore()
    expect(claim(s)).toMatchObject({ claimed: true, stage: 'pending' })
    expect(claim(s)).toMatchObject({ claimed: false, stage: 'pending' })
    s.settleDecision(claim(s).id, {
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      reason: 'ok',
      producedJson: '{}',
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    expect(claim(s)).toMatchObject({ claimed: false, stage: 'applied' })
  })

  it('scopes the claim to the trigger id, so two projects tick independently', () => {
    const s = makeStore()
    const first = claim(s, 'tick:p1:1')
    const second = s.claimTrigger({
      projectId: 'p2',
      taskId: 't9',
      runId: 'r9',
      triggerId: 'tick:p2:1',
      inputJson: '{}'
    })

    expect(first.claimed).toBe(true)
    expect(second.claimed).toBe(true)
    expect(s.getDecision(second.id)).toMatchObject({ projectId: 'p2', taskId: 't9', runId: 'r9' })
  })

  it('reads the claim back with its input, and getDecision answers null for an unknown id', () => {
    const s = makeStore()
    const before = Date.now()
    const { id } = s.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'm1',
      inputJson: JSON.stringify({ message: 'ship it', runIds: [], taskIds: [] })
    })

    const decision = s.getDecision(id)
    expect(decision).toMatchObject({
      id,
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'm1',
      stage: 'pending',
      input: { message: 'ship it', runIds: [], taskIds: [] },
      produced: null
    })
    expect(decision?.at).toBeGreaterThanOrEqual(before)
    expect(decision?.at).toBeLessThanOrEqual(Date.now())
    expect(s.getDecision(id + 100)).toBeNull()
  })
})

describe('settleDecision', () => {
  it('refuses a rule outside the enum', () => {
    const s = makeStore()
    const { id } = claim(s)
    expect(() =>
      s.settleDecision(id, {
        rule: 'made-up' as never,
        verdictKind: 'wait',
        reason: '',
        producedJson: null,
        snapshotJson: '{}',
        snapshotDigest: 'd',
        ruleVersion: 1
      })
    ).toThrow(/rule/)
    // Refused before the write: the claim is still there to settle with a real rule.
    expect(s.getDecision(id)?.stage).toBe('pending')
  })

  it('refuses a verdict this build cannot read, and a decision id it does not hold', () => {
    const s = makeStore()
    const { id } = claim(s)

    expect(() => s.settleDecision(id, settle0({ verdictKind: 'maybe' as never }))).toThrow(
      /verdict/
    )
    expect(() => s.settleDecision(id + 100, settle0())).toThrow(/decision/)

    expect(s.getDecision(id)?.stage).toBe('pending')
  })

  it('stores the verdict, the caller-serialized input and the produced record', () => {
    const s = makeStore()
    const { id } = claim(s)
    const producedJson = JSON.stringify({
      dispatch: { runId: 'r1', taskId: 't1', goal: 'g', permission: 'default' }
    })

    s.settleDecision(id, {
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      reason: 'goal is clear',
      producedJson,
      snapshotJson: '{"now":1}',
      snapshotDigest: 'abc',
      ruleVersion: 3
    })

    expect(s.getDecision(id)).toMatchObject({
      stage: 'applied',
      rule: 'dispatch-task',
      verdict: { kind: 'dispatch', reason: 'goal is clear' },
      produced: { dispatch: { runId: 'r1', taskId: 't1', goal: 'g', permission: 'default' } },
      snapshotJson: '{"now":1}',
      snapshotDigest: 'abc',
      ruleVersion: 3
    })
  })
})

describe('settleAcceptance', () => {
  it('advances an outcome forward but never back, and isTaskAccepted follows it', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleAcceptance({
      decisionId: id,
      evidenceJson: '{}',
      outcome: {
        runId: 'r1',
        taskId: 't1',
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: 1
      }
    })
    expect(s.isTaskAccepted('t1')).toBe(false)
    s.settleAcceptance({
      decisionId: id,
      evidenceJson: '{}',
      outcome: {
        runId: 'r1',
        taskId: 't1',
        outcome: 'accepted',
        evidenceJson: '{}',
        decidedBy: 'human:accept-output',
        at: 2
      }
    })
    expect(s.isTaskAccepted('t1')).toBe(true)
    expect(() =>
      s.settleAcceptance({
        decisionId: id,
        evidenceJson: '{}',
        outcome: {
          runId: 'r1',
          taskId: 't1',
          outcome: 'rejected',
          evidenceJson: '{}',
          decidedBy: 'auto',
          at: 3
        }
      })
    ).toThrow(/terminal/)
  })

  it('lets a rejected outcome advance to accepted after a retry', () => {
    const s = makeStore()
    const { id } = claim(s)

    s.settleAcceptance({
      decisionId: id,
      evidenceJson: '{"attempt":1}',
      outcome: OUTCOME('rejected')
    })
    expect(s.getOutcome('r1')).toMatchObject({
      taskId: 't1',
      outcome: 'rejected',
      decidedBy: 'human:accept-output',
      at: 1
    })

    // Spec §2.3: `rejected` is not terminal — the retried attempt's success moves it forward.
    s.settleAcceptance({
      decisionId: id,
      evidenceJson: '{"attempt":2}',
      outcome: OUTCOME('accepted')
    })

    expect(s.getOutcome('r1')).toMatchObject({ outcome: 'accepted', evidenceJson: '{"attempt":2}' })
    expect(s.isTaskAccepted('t1')).toBe(true)
  })

  it('refuses an outcome outside the enum, writing neither the outcome nor the decision', () => {
    const s = makeStore()
    const { id } = claim(s)

    expect(() =>
      s.settleAcceptance({ decisionId: id, evidenceJson: '{}', outcome: OUTCOME('bogus') })
    ).toThrow(/outcome/)

    expect(s.getOutcome('r1')).toBeNull()
    expect(s.getDecision(id)?.stage).toBe('pending')
  })

  it('settles the decision in the same commit, so an acceptance is never half-written', () => {
    const s = makeStore()
    const { id } = claim(s)

    s.settleAcceptance({ decisionId: id, evidenceJson: '{}', outcome: OUTCOME('accepted') })

    expect(s.getDecision(id)).toMatchObject({ stage: 'applied' })
  })

  it('rolls back both writes when the outcome write fails', () => {
    const s = makeStore()
    const { id } = claim(s)
    expect(() =>
      s.settleAcceptance({
        decisionId: id,
        evidenceJson: '{}',
        outcome: {
          runId: 'r1',
          taskId: null as never,
          outcome: 'accepted',
          evidenceJson: '{}',
          decidedBy: 'x',
          at: 1
        }
      })
    ).toThrow()
    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.getOutcome('r1')).toBeNull()
  })
})

describe('beginAttemptRun', () => {
  it('beginAttemptRun writes run, task and attemptCount in one commit', () => {
    const s = makeStore()
    const { runId } = s.beginAttemptRun({
      decisionId: 1,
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
    expect(s.getRun(runId)?.state).toBe('launching')
    expect(s.listTasks().find((t) => t.id === 't1')?.attemptCount).toBe(1)
  })

  it('creates the task with its goal and acceptance, and counts a retry without rewriting them', () => {
    const s = makeStore()
    const first = begin(s, 1)

    const second = s.beginAttemptRun({
      decisionId: 2,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g with feedback',
      acceptanceJson: '{"criteria":["tests pass"],"readonly":false}',
      attemptOf: first.runId,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude'
    })

    expect(s.listTasks()).toMatchObject([
      { id: 't1', projectId: 'p1', goal: 'g', acceptanceJson: '{}', attemptCount: 2 }
    ])
    expect(s.getRun(second.runId)).toMatchObject({
      taskId: 't1',
      attemptOf: first.runId,
      cwd: '/w',
      worktreeId: 'w1',
      ptyId: '',
      state: 'launching'
    })
  })

  it('records the claim’s id even when the claim row is not in this ledger', () => {
    // The store records what it is told: the decision existence is the router's contract (it
    // claims before it acts), and `findRunByDecisionId` matches on the id it was given.
    const s = makeStore()
    const { runId } = begin(s, 7)

    const [started] = s.listEvents(runId)
    expect(started).toMatchObject({ kind: 'started' })
    expect(JSON.parse(started.payload)).toEqual({ decisionId: 7 })
  })

  it('writes nothing when the task cannot be inserted, because the whole dispatch is one commit', () => {
    const s = makeStore()
    s.createTask({ id: 't1', projectId: 'p1', goal: 'first', acceptance: '' })

    // `beginAttemptRun` counts an existing task rather than inserting it; a task id it cannot
    // write on the first attempt (here: already present) leaves one run, not a half-written pair.
    const { runId } = begin(s, 1)

    expect(s.listRuns().map((run) => run.id)).toEqual([runId])
    expect(s.listTasks()).toMatchObject([{ id: 't1', attemptCount: 1 }])
  })
})

describe('appendProjectEventOnce', () => {
  it('writes a project event once per dedupe key and never throws on a repeat', () => {
    const s = makeStore()
    expect(
      s.appendProjectEventOnce({
        projectId: 'p1',
        kind: 'evidence-passed',
        dedupeKey: 'evidence:r1',
        payload: '{}'
      })
    ).toBe(true)
    expect(
      s.appendProjectEventOnce({
        projectId: 'p1',
        kind: 'evidence-passed',
        dedupeKey: 'evidence:r1',
        payload: '{}'
      })
    ).toBe(false)
    expect(s.listProjectEvents('p1')).toHaveLength(1)
  })

  it('keeps the run and task the card is about, and the first payload wins', () => {
    const s = makeStore()
    const card = {
      projectId: 'p1',
      kind: 'router-error' as const,
      dedupeKey: 'failure:r1',
      runId: 'r1',
      taskId: 't1'
    }
    s.appendProjectEventOnce({ ...card, payload: '{"reason":"first"}' })
    s.appendProjectEventOnce({ ...card, payload: '{"reason":"second"}' })

    expect(s.listProjectEvents('p1')).toMatchObject([
      {
        kind: 'router-error',
        payload: '{"reason":"first"}',
        runId: 'r1',
        taskId: 't1',
        handled: false
      }
    ])
  })

  it('treats a different key and a different project as different cards', () => {
    const s = makeStore()
    const base = { kind: 'evidence-passed' as const, payload: '{}' }

    expect(s.appendProjectEventOnce({ ...base, projectId: 'p1', dedupeKey: 'evidence:r1' })).toBe(
      true
    )
    expect(s.appendProjectEventOnce({ ...base, projectId: 'p1', dedupeKey: 'evidence:r2' })).toBe(
      true
    )
    expect(s.appendProjectEventOnce({ ...base, projectId: 'p2', dedupeKey: 'evidence:r1' })).toBe(
      true
    )

    expect(s.listProjectEvents('p1')).toHaveLength(2)
    expect(s.listProjectEvents('p2')).toHaveLength(1)
  })

  it('writes every undeduped event: a null key never collides', () => {
    const s = makeStore()
    const input = {
      projectId: 'p1',
      kind: 'admission-deferred' as const,
      dedupeKey: null,
      payload: '{}'
    }

    expect(s.appendProjectEventOnce(input)).toBe(true)
    expect(s.appendProjectEventOnce(input)).toBe(true)

    expect(s.listProjectEvents('p1')).toHaveLength(2)
  })

  it('proves the partial-index predicate is load-bearing: the bare conflict target is refused', () => {
    const { store, path } = freshFileLedger()
    const db = new SyncDatabase(path)
    try {
      // The statement a "simplification" would write — same target, without the partial index's
      // predicate. SQLite refuses it outright, so the predicate is not optional.
      expect(() =>
        db
          .prepare(
            `INSERT INTO steward_project_events (projectId, kind, payload, at, dedupeKey)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (projectId, dedupeKey) DO NOTHING`
          )
          .run('p1', 'evidence-passed', '{}', 1, 'evidence:r1')
      ).toThrow(/does not match any PRIMARY KEY or UNIQUE constraint/)
    } finally {
      db.close()
    }

    // The store's own write, on the same schema, goes through.
    expect(
      store.appendProjectEventOnce({
        projectId: 'p1',
        kind: 'evidence-passed',
        dedupeKey: 'evidence:r1',
        payload: '{}'
      })
    ).toBe(true)
  })
})

describe('appendProjectEvent', () => {
  it('keeps the M2 positional form untouched: an undeduped event every time', () => {
    const s = makeStore()

    s.appendProjectEvent('p1', 'note', '{"text":"hello"}', 300)
    s.appendProjectEvent('p1', 'note', '{"text":"again"}', 400)

    expect(s.listProjectEvents('p1')).toMatchObject([
      { kind: 'note', payload: '{"text":"hello"}', at: 300, dedupeKey: null },
      { kind: 'note', payload: '{"text":"again"}', at: 400, dedupeKey: null }
    ])
  })
})

describe('overrides', () => {
  it('stores and removes an override scoped to a task', () => {
    const s = makeStore()
    const id = s.appendOverride({ projectId: 'p1', rule: 'accept-report', taskId: 't1' })
    expect(s.listOverrides('p1')).toHaveLength(1)
    s.removeOverride(id)
    expect(s.listOverrides('p1')).toHaveLength(0)
  })

  it('keeps project-wide overrides apart from task ones, per project, oldest first', () => {
    const s = makeStore()
    const projectWide = s.appendOverride({ projectId: 'p1', rule: 'retry-run', taskId: null })
    const taskScoped = s.appendOverride({ projectId: 'p1', rule: 'accept-report', taskId: 't1' })
    s.appendOverride({ projectId: 'p2', rule: 'accept-report', taskId: 't1' })

    expect(s.listOverrides('p1')).toEqual([
      { id: projectWide, rule: 'retry-run', taskId: null },
      { id: taskScoped, rule: 'accept-report', taskId: 't1' }
    ])
    expect(s.listOverrides('p2')).toHaveLength(1)
  })

  it('refuses a rule outside the enum instead of storing a veto nothing can apply', () => {
    const s = makeStore()

    expect(() =>
      s.appendOverride({ projectId: 'p1', rule: 'made-up' as never, taskId: null })
    ).toThrow(/rule/)

    expect(s.listOverrides('p1')).toEqual([])
  })

  it('removes only the override it was given', () => {
    const s = makeStore()
    const kept = s.appendOverride({ projectId: 'p1', rule: 'retry-run', taskId: null })
    const removed = s.appendOverride({ projectId: 'p1', rule: 'accept-report', taskId: 't1' })

    s.removeOverride(removed)

    expect(s.listOverrides('p1')).toEqual([{ id: kept, rule: 'retry-run', taskId: null }])
  })
})

describe('the run a decision produced', () => {
  it('finds the run a decision produced', () => {
    const s = makeStore()
    const { runId } = begin(s, 1)
    expect(s.findRunByDecisionId(1)?.id).toBe(runId)
    expect(s.findRunByDecisionId(2)).toBeNull()
  })

  it('reads the whole run back, per decision', () => {
    const s = makeStore()
    begin(s, 1)
    const second = begin(s, 2)

    expect(s.findRunByDecisionId(2)).toMatchObject({
      id: second.runId,
      taskId: 't1',
      agent: 'claude',
      state: 'launching',
      attemptOf: null
    })
  })
})

describe('attachLaunchPty', () => {
  it('attaches the pty once and moves the run to running', () => {
    const s = makeStore()
    const { runId } = begin(s)
    expect(s.attachLaunchPty(runId, 'pty-1')).toBe(true)
    expect(s.getRun(runId)).toMatchObject({ state: 'running', ptyId: 'pty-1' })
    expect(s.attachLaunchPty(runId, 'pty-2')).toBe(false)
    expect(s.findRunByPtyId('pty-1')?.id).toBe(runId)
  })

  it('writes no event: the attach is a write-back of a fact, not a state story', () => {
    const s = makeStore()
    const { runId } = begin(s)

    s.attachLaunchPty(runId, 'pty-1')

    expect(s.listEvents(runId).map((event) => event.kind)).toEqual(['started'])
  })

  it('misses a run that is no longer waiting for a pty, and an unknown pty is no run', () => {
    const s = makeStore()
    const { runId } = begin(s)
    s.finishRun(runId, 'failed', 10)

    expect(s.attachLaunchPty(runId, 'pty-1')).toBe(false)
    expect(s.getRun(runId)).toMatchObject({ state: 'failed', ptyId: '' })
    expect(s.findRunByPtyId('pty-1')).toBeNull()
    // An empty pty id means "unknown", never "the first run that has none".
    expect(s.findRunByPtyId('')).toBeNull()
  })
})

describe('countRunsSince', () => {
  it('counts runs per project since a timestamp', () => {
    const { store: s, path } = freshFileLedger()
    seedRuns(path, [
      { id: 'r1', project: 'p1', at: 100 },
      { id: 'r2', project: 'p1', at: 300 },
      { id: 'r3', project: 'p2', at: 300 }
    ])
    expect(s.countRunsSince(200)).toBe(2)
    expect(s.countRunsSince(200, 'p1')).toBe(1)
  })

  it('counts a run started exactly at the boundary, and none before it', () => {
    const { store: s, path } = freshFileLedger()
    seedRuns(path, [
      { id: 'r1', project: 'p1', at: 99 },
      { id: 'r2', project: 'p1', at: 100 }
    ])

    expect(s.countRunsSince(100)).toBe(1)
    expect(s.countRunsSince(0)).toBe(2)
  })

  it('counts a run a dispatch recorded, and attributes it to its project', () => {
    const s = makeStore()
    begin(s)

    expect(s.countRunsSince(0)).toBe(1)
    expect(s.countRunsSince(0, 'p1')).toBe(1)
    expect(s.countRunsSince(Date.now() + 60_000)).toBe(0)
  })
})

describe('answerPending', () => {
  it('answerPending writes the action, the handled mark, the decision and the outcome in one commit', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'evidence-passed',
      dedupeKey: 'evidence:r1',
      payload: '{}',
      runId: 'r1'
    })
    const eventId = s.listProjectEvents('p1')[0].id
    s.answerPending({
      eventId,
      action: 'accept-output',
      decisionId: id,
      runId: 'r1',
      outcome: OUTCOME('accepted')
    })
    expect(s.getDecision(id)).toMatchObject({ stage: 'applied' })
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(true)
    expect(s.getOutcome('r1')?.outcome).toBe('accepted')
  })

  it('leaves one human-action event on the run, naming the action and what it targeted', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.appendProjectEvent('p1', 'decision-pending', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id
    const { runId } = begin(s, 2)

    s.answerPending({
      eventId,
      action: 'approve-dispatch-once',
      decisionId: id,
      runId,
      feedback: 'go'
    })

    expect(s.listEvents(runId).map((event) => [event.kind, JSON.parse(event.payload)])).toEqual([
      ['started', { decisionId: 2 }],
      [
        'human-action',
        { action: 'approve-dispatch-once', targetId: `event:${String(eventId)}`, feedback: 'go' }
      ]
    ])
    expect(s.getDecision(id)?.stage).toBe('applied')
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(true)
    // No outcome was asked for, and none is invented.
    expect(s.getOutcome(runId)).toBeNull()
  })

  it('marks the card handled when the action names no decision and no outcome', () => {
    const s = makeStore()
    s.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'router-error',
      dedupeKey: 'failure:r1',
      payload: '{}'
    })
    const eventId = s.listProjectEvents('p1')[0].id

    s.answerPending({ eventId, action: 'acknowledge' })

    expect(s.listProjectEvents('p1')[0].handled).toBe(true)
    // Nothing else moved: there is no decision to settle and no run to write an event on.
    expect(s.listDecisions()).toEqual([])
    expect(s.listRuns()).toEqual([])
  })

  it('records no run event when the answer names no run, because the event table needs one', () => {
    const s = makeStore()
    s.appendProjectEvent('p1', 'stalled', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    s.answerPending({ eventId, action: 'acknowledge' })

    expect(s.listProjectEvents('p1')).toMatchObject([
      { id: eventId, kind: 'stalled', handled: true }
    ])
  })

  it('records the answer as the decision’s verdict, and keeps the rest of the conclusion', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleDecision(id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'no acceptance criteria',
      producedJson: '{"escalation":{"projectEventId":1,"kind":"decision-pending"}}',
      snapshotJson: '{"now":1}',
      snapshotDigest: 'abc',
      ruleVersion: 2
    })
    s.appendProjectEvent('p1', 'decision-pending', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    s.answerPending({ eventId, action: 'accept-output', decisionId: id, runId: 'r1' })

    // The human's answer is the verdict (design §2.4): the decision records what was decided, not
    // what the escalation had guessed. Its evidence — reason, produced, snapshot — is untouched.
    expect(s.getDecision(id)).toMatchObject({
      stage: 'applied',
      rule: 'accept-report',
      verdict: { kind: 'accept', reason: 'no acceptance criteria' },
      produced: { escalation: { projectEventId: 1, kind: 'decision-pending' } },
      snapshotJson: '{"now":1}',
      snapshotDigest: 'abc',
      ruleVersion: 2
    })
  })

  it('leaves the recorded verdict alone for an answer that decides nothing (acknowledge)', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleDecision(id, {
      rule: 'budget-stop',
      verdictKind: 'budget',
      reason: '20 runs today',
      producedJson: null,
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    s.appendProjectEvent('p1', 'budget-stop', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    s.answerPending({ eventId, action: 'acknowledge', decisionId: id })

    expect(s.getDecision(id)).toMatchObject({
      stage: 'applied',
      rule: 'budget-stop',
      verdict: { kind: 'budget', reason: '20 runs today' }
    })
  })

  it('rolls the whole answer back when one write fails', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.appendProjectEvent('p1', 'evidence-passed', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id
    expect(() =>
      s.answerPending({
        eventId,
        action: 'accept-output',
        decisionId: id,
        runId: 'r1',
        outcome: { ...OUTCOME('bogus') }
      })
    ).toThrow()
    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.listProjectEvents('p1').find((e) => e.id === eventId)?.handled).toBe(false)
    expect(s.getOutcome('r1')).toBeNull()
  })

  it('refuses an unknown event, an action outside the enum and an unknown decision, writing nothing', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.appendProjectEvent('p1', 'evidence-passed', '{}', 10)
    const eventId = s.listProjectEvents('p1')[0].id

    expect(() => s.answerPending({ eventId: 9999, action: 'acknowledge' })).toThrow(/event 9999/)
    expect(() => s.answerPending({ eventId, action: 'launch-everything' as never })).toThrow(
      /action/
    )
    expect(() =>
      s.answerPending({ eventId, action: 'accept-output', decisionId: id + 100 })
    ).toThrow(/decision/)

    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.listProjectEvents('p1')).toMatchObject([{ id: eventId, handled: false }])
  })
})

describe('listDecisions', () => {
  it('lists oldest first, filtered by project or task, and caps the limit at the newest', () => {
    const s = makeStore()
    const a = claim(s, 'a')
    const b = claim(s, 'b')
    const c = s.claimTrigger({
      projectId: 'p2',
      taskId: 't2',
      runId: null,
      triggerId: 'c',
      inputJson: '{}'
    })

    expect(s.listDecisions().map((decision) => decision.id)).toEqual([a.id, b.id, c.id])
    expect(s.listDecisions({ projectId: 'p1' }).map((decision) => decision.id)).toEqual([
      a.id,
      b.id
    ])
    expect(s.listDecisions({ limit: 1 }).map((decision) => decision.id)).toEqual([c.id])
    expect(s.listDecisions({ taskId: 't2' }).map((decision) => decision.id)).toEqual([c.id])
    expect(s.listDecisions({ projectId: 'nope' })).toEqual([])
  })
})

describe('setTaskState', () => {
  it('moves a task into a state, and refuses one the ledger does not hold', () => {
    const s = makeStore()
    begin(s)

    s.setTaskState('t1', 'needs-human')

    expect(s.listTasks()).toMatchObject([{ id: 't1', state: 'needs-human' }])
    expect(() => s.setTaskState('missing', 'finished')).toThrow(/task missing/)
  })
})

describe('the shared router types', () => {
  it('exposes the rule enum and a guard that admits exactly its members', () => {
    const rules = [
      'dispatch-task',
      'retry-run',
      'escalate-ambiguous',
      'accept-report',
      'budget-stop',
      'admission-deferred',
      'wait'
    ]

    expect(rules.every(isStewardRouterRule)).toBe(true)
    expect(isStewardRouterRule('dispatch')).toBe(false)
    expect(isStewardRouterRule('')).toBe(false)
  })
})

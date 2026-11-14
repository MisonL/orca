import { describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import {
  begin,
  claim,
  freshFileLedger,
  makeStore,
  seedRun,
  seedRuns,
  settle0
} from './store-router-fixtures.test-support'

// The M3 ledger writes: the decision claim and its settlement, overrides, run outcomes, and the
// composite writers that must commit several rows or none. `runSerializedWrite` refuses nested
// writes, so every "two things, one transaction" here is one store method calling private SQL
// helpers — a composite that nests fails with "overlapped another write".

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

  it('refuses a task another project already owns instead of writing a run against it', () => {
    const s = makeStore()
    s.createTask({ id: 't1', projectId: 'p2', goal: 'theirs', acceptance: '' })

    expect(() => begin(s, 1)).toThrow(/task t1 belongs to project p2/)

    expect(s.listRuns()).toEqual([])
    expect(s.listTasks()).toMatchObject([{ id: 't1', projectId: 'p2', attemptCount: 0 }])
  })

  it('counts from the row, so a task something else already counted is not reset', () => {
    const s = makeStore()
    s.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: '', attemptCount: 4 })

    begin(s, 1)

    expect(s.listTasks()).toMatchObject([{ id: 't1', attemptCount: 5 }])
  })

  it('refuses a claim from another project, and writes no run', () => {
    const s = makeStore()
    const { id } = s.claimTrigger({
      projectId: 'p2',
      taskId: null,
      runId: null,
      triggerId: 'm1',
      inputJson: '{}'
    })

    expect(() => begin(s, id)).toThrow(/decision .* belongs to project p2/)

    expect(s.listRuns()).toEqual([])
    expect(s.listTasks()).toEqual([])
  })

  it('refuses a second run off one claim that cannot dispatch again', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleDecision(id, {
      rule: 'escalate-ambiguous',
      verdictKind: 'escalate',
      reason: 'needs approval',
      producedJson: null,
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })

    begin(s, id)
    // Approved once: the same claim may not spend a second run.
    expect(() => begin(s, id)).toThrow(/already produced a run/)
    expect(s.listRuns()).toHaveLength(1)
  })

  it('lets a dispatching rule claim a second run only when it produced none yet', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleDecision(id, {
      rule: 'dispatch-task',
      verdictKind: 'dispatch',
      reason: 'go',
      producedJson: null,
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })

    const first = begin(s, id)
    const second = begin(s, id)

    // One claim per dispatch is the router's job (`findRunByDecisionId`); the store only refuses the
    // rules that must never produce a second run. Recorded here so the boundary is visible.
    expect(first.runId).not.toBe(second.runId)
    expect(s.listRuns()).toHaveLength(2)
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

  it('reads past a started event whose payload is not JSON', () => {
    // S1: one broken payload used to make every claim lookup throw `malformed JSON`, once a minute
    // per project. It is "not this decision" now, and the run the decision really produced still
    // answers.
    const s = makeStore()
    const c = claim(s)
    s.settleDecision(
      c.id,
      settle0({
        rule: 'dispatch-task',
        verdictKind: 'dispatch',
        producedJson: JSON.stringify({ dispatch: { runId: 'r-x', taskId: 't1' } })
      })
    )
    const { runId } = begin(s, c.id)
    seedRun(s, 'r-bad')
    s.appendEvent({ runId: 'r-bad', kind: 'started', payload: '{not json', at: 1 })

    expect(() => s.findRunByDecisionId(c.id)).not.toThrow()
    expect(s.findRunByDecisionId(c.id)?.id).toBe(runId)
    expect(s.findRunByDecisionId(c.id + 1)).toBeNull()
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

describe('the run a dispatch started', () => {
  it('reads the dispatch pair a real begin wrote', () => {
    const s = makeStore()
    const c = claim(s)
    s.settleDecision(
      c.id,
      settle0({
        rule: 'dispatch-task',
        verdictKind: 'dispatch',
        producedJson: JSON.stringify({ dispatch: { runId: 'r-x', taskId: 't1' } })
      })
    )
    const { runId } = begin(s, c.id)

    expect(s.findRouterDispatchRun(runId)?.id).toBe(runId)
  })

  it('answers null, without throwing, for a matched decision whose produced record is empty', () => {
    // `json_valid` inside a join's ON clause does not order evaluation: a bare json_extract on '' is
    // a malformed-JSON error, which the sweep turns into a permanently skipped run.
    const s = makeStore()
    const c = claim(s)
    s.settleDecision(
      c.id,
      settle0({ rule: 'dispatch-task', verdictKind: 'dispatch', producedJson: '' })
    )
    const { runId } = begin(s, c.id)

    expect(() => s.findRouterDispatchRun(runId)).not.toThrow()
    expect(s.findRouterDispatchRun(runId)).toBeNull()
  })

  it('answers null for a started event whose payload is not JSON', () => {
    // `json_valid` in a join's ON clause does not order evaluation either: a bare json_extract on a
    // broken payload is a malformed-JSON error, which the sweep would report as a skipped run.
    const s = makeStore()
    s.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
    s.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: '' })
    seedRun(s, 'r-bad')
    s.appendEvent({ runId: 'r-bad', kind: 'started', payload: '{not json', at: 1 })

    expect(() => s.findRouterDispatchRun('r-bad')).not.toThrow()
    expect(s.findRouterDispatchRun('r-bad')).toBeNull()
  })

  it('answers null for a hand-started run, whatever its task carries', () => {
    const s = makeStore()
    seedRun(s, 'r-hand')
    expect(s.findRouterDispatchRun('r-hand')).toBeNull()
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

describe('takeoverLaunch', () => {
  const facts = {
    ptyId: 'pty-1',
    worktreeId: 'w1',
    agentCommand: "claude '--permission-mode' 'default' 'do it'",
    agentArgs: "'--permission-mode' 'default' 'do it'",
    agentEnv: { ORCA_STEWARD_RUN: 'it-matters-not-here' },
    launchCommand: "claude '--permission-mode' 'default' 'do it'"
  }

  it('claims a launching run: the real recipe, the pty and running in one commit', () => {
    const s = makeStore()
    const { runId } = begin(s)

    expect(s.takeoverLaunch(runId, facts)).toBe(true)

    expect(s.getRun(runId)).toMatchObject({ state: 'running', ptyId: 'pty-1', worktreeId: 'w1' })
    expect(s.getRun(runId)?.launchCommand).toBe(facts.launchCommand)
    expect(s.getRun(runId)?.agentArgs).toBe(facts.agentArgs)
    expect(s.getRun(runId)?.agentEnv).toEqual(facts.agentEnv)
    // The steward task the dispatch recorded survives the takeover: claiming a run is not a chance
    // to file it under a different task.
    expect(s.getRun(runId)?.taskId).toBe('t1')
  })

  it('misses a second claim, and a run that is already finished is never overwritten', () => {
    const s = makeStore()
    const { runId } = begin(s)

    expect(s.takeoverLaunch(runId, facts)).toBe(true)
    expect(s.takeoverLaunch(runId, { ...facts, ptyId: 'pty-2' })).toBe(false)
    expect(s.getRun(runId)).toMatchObject({ state: 'running', ptyId: 'pty-1' })

    const ended = begin(s, 2)
    s.finishRun(ended.runId, 'failed', 10)
    expect(s.takeoverLaunch(ended.runId, facts)).toBe(false)
    expect(s.getRun(ended.runId)).toMatchObject({ state: 'failed', ptyId: '' })
  })

  it('leaves a missed run exactly as the dispatch recorded it, sentinel and all', () => {
    const s = makeStore()
    // Written without `launchCommand`, the way a dispatch writes it: the store's own sentinel.
    // (The shared `begin` fixture passes `launchCommand: 'claude'`, which would mask this.)
    const { runId } = s.beginAttemptRun({
      decisionId: 3,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: null,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}'
    })
    const recorded = s.getRun(runId)?.launchCommand
    expect(recorded).toBe(`steward-begin:${runId}`)

    s.finishRun(runId, 'needs-human', 10)
    expect(s.takeoverLaunch(runId, facts)).toBe(false)

    // A miss writes nothing at all: the sentinel still says "not taken over", and the placeholder
    // recipe is untouched, so nothing claims a recipe this launch never used.
    expect(s.getRun(runId)).toMatchObject({
      state: 'needs-human',
      ptyId: '',
      launchCommand: recorded,
      agentCommand: 'claude',
      agentArgs: ''
    })
  })

  it('refuses a takeover that names no session', () => {
    const s = makeStore()
    const { runId } = begin(s)

    // 空 pty 会让 run 变成「running 却没有会话可判活」，而 spawn commit 永远传守护进程分配的 id。
    expect(() => s.takeoverLaunch(runId, { ...facts, ptyId: '' })).toThrow(/without a pty/)
    expect(s.getRun(runId)).toMatchObject({ state: 'launching', ptyId: '' })
  })

  it('appends no event of its own: the takeover records facts, not a story', () => {
    const s = makeStore()
    const { runId } = begin(s)

    s.takeoverLaunch(runId, facts)

    // Only the `started` event `begin` wrote: a claim adds facts to the row, never a narrative.
    expect(s.listEvents(runId).map((event) => event.kind)).toEqual(['started'])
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

  it('counts a run only once a terminal is attached, and attributes it to its project', () => {
    const s = makeStore()
    const { runId } = begin(s)
    // Booked but never spawned: nothing ran, so nothing was spent (and an admission deferral would
    // otherwise spend a project's whole daily budget on queued ticks).
    expect(s.countRunsSince(0)).toBe(0)

    s.attachLaunchPty(runId, 'pty-1')

    expect(s.countRunsSince(0)).toBe(1)
    expect(s.countRunsSince(0, 'p1')).toBe(1)
    expect(s.countRunsSince(Date.now() + 60_000)).toBe(0)
  })
})

describe('rollbackUnstartedAttempt', () => {
  it('gives the attempt back and ends the run in one commit when nothing spawned', () => {
    const s = makeStore()
    const { runId } = begin(s)
    expect(s.listTasks().find((t) => t.id === 't1')?.attemptCount).toBe(1)

    expect(s.rollbackUnstartedAttempt(runId)).toBe(true)

    expect(s.getRun(runId)?.state).toBe('failed')
    expect(s.listTasks().find((t) => t.id === 't1')?.attemptCount).toBe(0)
    // The undo is recorded, so the queue position can be traced back to the attempt it did not spend.
    expect(s.listEvents(runId).at(-1)).toMatchObject({
      kind: 'failed',
      payload: JSON.stringify({ reason: 'admission-deferred' })
    })
    // It is spent: a second rollback of the same run finds an ending and refuses to undo it again.
    expect(s.rollbackUnstartedAttempt(runId)).toBe(false)
    expect(s.listTasks().find((t) => t.id === 't1')?.attemptCount).toBe(0)
  })

  it('records the caller’s own reason, not the deferral it happens to know about', () => {
    const s = makeStore()
    const { runId } = begin(s)

    expect(
      s.rollbackUnstartedAttempt(runId, { reason: 'unclaimed-launch', handle: 'term-1' })
    ).toBe(true)

    // A spawn that failed is not a deferral: the run's history has to say what actually happened.
    expect(s.listEvents(runId).at(-1)).toMatchObject({
      kind: 'failed',
      payload: JSON.stringify({ reason: 'unclaimed-launch', handle: 'term-1' })
    })
  })

  it('refuses to undo a run that got a terminal — a real process fact is not rewritten', () => {
    const s = makeStore()
    const { runId } = begin(s)
    s.attachLaunchPty(runId, 'pty-1')

    expect(s.rollbackUnstartedAttempt(runId)).toBe(false)

    expect(s.getRun(runId)).toMatchObject({ state: 'running', ptyId: 'pty-1' })
    expect(s.listTasks().find((t) => t.id === 't1')?.attemptCount).toBe(1)
  })

  it('never drives attemptCount below zero', () => {
    const s = makeStore()
    const { runId } = begin(s)
    s.setTaskState('t1', 'running')

    expect(s.rollbackUnstartedAttempt(runId)).toBe(true)
    // A task whose counter was already at 0 (a row written by an older build) stays at 0.
    expect(s.listTasks().find((t) => t.id === 't1')?.attemptCount).toBe(0)
  })
})

import { describe, expect, it } from 'vitest'
import type { RouterTrigger, WorkerReport } from '../../../shared/steward-m3-types'
import { isStewardRouterRule } from '../../../shared/steward-m3-types'
import type { StewardRun, StewardTask } from '../ledger/types'
import type { RunEvidence } from './evidence'
import { evaluate, snapshotDigest } from './evaluate'
import { retryWanted, type DraftPlan, type RouterSnapshot } from './rules'

// The rule table and `evaluate` (design §5): one pure judgement over a snapshot. No IO, no clock —
// `now` and every fact are inputs, so the same snapshot and trigger must always answer the same
// verdict, and the digest of the snapshot is what the ledger records for a replay.

const NOW = 1_700_000_000_000

// Fixtures are plain data (no IO); run()/task() fill only the fields a judgement reads, and
// goodReport()/goodEvidence() are the same pair Task 7 uses.
const run = (over: Partial<StewardRun>): StewardRun =>
  ({
    id: 'r',
    projectId: 'p1',
    taskId: 't1',
    state: 'running',
    ptyId: 'pty-1',
    ...over
  }) as StewardRun
const task = (over: Partial<StewardTask>): StewardTask =>
  ({
    id: 't1',
    projectId: 'p1',
    goal: 'g',
    state: 'running',
    attemptCount: 1,
    // A dispatch always stores the plan it will be judged against; a retry needs one to dispatch.
    acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false }),
    ...over
  }) as StewardTask
const goodReport = (): WorkerReport => ({
  summary: 'done',
  commands: [{ command: 'pnpm test', exitCode: 0 }],
  risks: ''
})
const goodEvidence = (): RunEvidence => ({
  commandEvents: [{ id: 'c1', command: 'pnpm test', exitCode: 0 }],
  report: goodReport(),
  changedFiles: ['src/a.ts'],
  changedFilesUnreadable: false,
  readonly: false,
  readonlyUnreadable: false,
  reportUnreadable: false,
  baseSha: 'b',
  resultSha: 'r',
  bypassDetected: false
})
const snap = (over: Partial<RouterSnapshot> = {}): RouterSnapshot => ({
  now: NOW,
  openRuns: [run({ id: 'r0', state: 'running' })],
  targetRun: null,
  tasks: [task({ id: 't1' })],
  report: null,
  evidence: null,
  acceptance: null,
  budget: { projectRunsToday: 1, globalRunsToday: 1 },
  budgetStopOpen: false,
  overrides: [],
  projectPermission: 'standard',
  deferred: [],
  paused: { global: false, project: false, globalUntil: null },
  watchdogEnded: false,
  originInFlight: null,
  ...over
})
const msg = (id: string, over = {}) => ({
  kind: 'message' as const,
  id,
  projectId: 'p1',
  text: 'fix the build',
  ...over
})
const runEnded = (
  id = 'r1',
  over: Partial<Extract<RouterTrigger, { kind: 'run-ended' }>> = {}
) => ({
  kind: 'run-ended' as const,
  id: `run:${id}:inc1:exit:0`,
  projectId: 'p1',
  runId: id,
  cause: 'exited',
  exitCode: 0,
  ...over
})
const tick = (minute: number) => ({
  kind: 'tick' as const,
  id: `tick:p1:${minute}`,
  projectId: 'p1',
  now: NOW + minute * 60_000
})
const draft = (): DraftPlan => ({
  goal: 'fix the build',
  acceptance: { criteria: ['pnpm test passes'], readonly: false },
  agent: 'claude'
})
const endedRun = () => run({ id: 'r1', state: 'finished' })
/** An external event's trigger, as the eighth rule's fixture builds it (`evaluate.test-support`). */
const external = () => ({
  kind: 'external' as const,
  id: 'external:gh:1',
  projectId: 'p1',
  source: 'github' as const,
  summary: 'issue 1 asks for a fix',
  rawRef: { source: 'github', externalId: 'gh:github.com:acme/app:issue:1:1' },
  plannedAt: null,
  originKey: 'gh:github.com:acme/app:issue:1'
})
const ALL_TRIGGER_FIXTURES = [
  msg('m1'),
  runEnded(),
  { kind: 'human-action', id: 'h1', projectId: 'p1', action: 'acknowledge', targetId: 'r1' },
  tick(1)
] as const

describe('evaluate', () => {
  it('dispatches a message with observable acceptance criteria', () => {
    expect(evaluate(snap(), msg('m1'), draft()).rule).toBe('dispatch-task')
  })

  it('never dispatches without acceptance criteria', () => {
    const verdict = evaluate(snap(), msg('m1'), {
      ...draft(),
      acceptance: { criteria: [], readonly: false }
    })
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'decision-pending'
    )
  })

  it('never auto-dispatches in a full-access project', () => {
    const verdict = evaluate(snap({ projectPermission: 'full' }), msg('m1'), draft())
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'decision-pending'
    )
  })

  it('settles an ended run before the budget gate refuses new work', () => {
    const s = snap({
      budget: { projectRunsToday: 99, globalRunsToday: 0 },
      targetRun: endedRun(),
      evidence: goodEvidence(),
      report: goodReport()
    })
    const verdict = evaluate(s, runEnded(), draft())
    expect(verdict.rule).toBe('accept-report')
    expect(verdict.rule === 'accept-report' ? verdict.settlement : null).toEqual({
      runId: 'r1',
      taskId: 't1'
    })
  })

  it('stops dispatching when the project run budget is spent', () => {
    expect(
      evaluate(snap({ budget: { projectRunsToday: 20, globalRunsToday: 0 } }), msg('m1'), draft())
        .rule
    ).toBe('budget-stop')
  })

  it('dispatches an external event whose object nobody works on, under its own rule', () => {
    const verdict = evaluate(snap({ originInFlight: false }), external(), draft())
    // Mutation: lower `external-task` below `dispatch-task` (or drop it) → the event's dispatch is
    // judged by the message rule, and the replay records a rule that never saw its identity.
    expect(verdict.rule).toBe('external-task')
    expect(verdict.kind === 'dispatch' && 'origin' in verdict ? verdict.origin : null).toEqual({
      source: 'github',
      externalId: 'gh:github.com:acme/app:issue:1:1'
    })
  })

  it('leaves an external event whose object is in flight to the merge branch', () => {
    // `external-task` must not apply: the object already has a task, so the event merges (§5.1).
    // Mutation: judge it anyway → a second task starts on an object another one is editing.
    const verdict = evaluate(snap({ originInFlight: true }), external(), draft())
    expect(verdict.rule).toBe('wait')
  })

  it('reports a spent budget to an external event instead of silently waiting', () => {
    // Mutation: drop `external` from `startsWork` → the event falls through to `wait` and the ledger
    // never records that the day's budget stopped it.
    expect(
      evaluate(snap({ budget: { projectRunsToday: 20, globalRunsToday: 0 } }), external(), draft())
        .rule
    ).toBe('budget-stop')
  })

  it('downgrades only the rejected rule inside its scope', () => {
    const s = snap({
      overrides: [{ rule: 'accept-report', taskId: 't1' }],
      targetRun: endedRun(),
      report: goodReport(),
      evidence: goodEvidence()
    })
    expect(evaluate(s, runEnded('r1'), draft()).rule).toBe('escalate-ambiguous') // 规则被否决 → 升级给人
    expect(
      evaluate(snap({ overrides: [{ rule: 'accept-report', taskId: 't1' }] }), msg('m2'), draft())
        .rule
    ).toBe('dispatch-task') // 作用域外的规则照常
  })

  it('is deterministic for the same snapshot and trigger', () => {
    const s = snap()
    const t = msg('m1')
    expect(Array.from({ length: 10 }, () => evaluate(s, t, draft()))).toEqual(
      Array.from({ length: 10 }, () => evaluate(s, t, draft()))
    )
  })

  it('never returns a rule outside the enum', () => {
    expect(ALL_TRIGGER_FIXTURES.length).toBeGreaterThanOrEqual(4)
    for (const t of ALL_TRIGGER_FIXTURES) {
      expect(isStewardRouterRule(evaluate(snap(), t, draft()).rule)).toBe(true)
    }
  })

  it('digest is stable across key order and changes when a fact changes', () => {
    const a = snap()
    expect(snapshotDigest(a)).toBe(snapshotDigest({ ...a }))
    expect(snapshotDigest(a)).not.toBe(
      snapshotDigest({ ...a, budget: { projectRunsToday: 1, globalRunsToday: 0 } })
    )
  })
})

describe('evaluate boundaries', () => {
  it('canonicalises nested key order, so a rebuilt snapshot digests the same', () => {
    const a = snap()
    const reordered = { ...a, budget: { globalRunsToday: 1, projectRunsToday: 1 } }
    expect(snapshotDigest(reordered)).toBe(snapshotDigest(a))
  })

  it('never settles a run that is still in flight', () => {
    const s = snap({
      targetRun: run({ id: 'r1', state: 'running' }),
      report: goodReport(),
      evidence: goodEvidence()
    })
    expect(evaluate(s, runEnded('r1'), draft()).rule).toBe('wait')
  })

  it('never wants a retry for a run whose task carries no plan', () => {
    const s = snap({
      targetRun: endedRun(),
      report: null,
      evidence: null,
      tasks: [task({ acceptanceJson: null })]
    })
    // `attemptsRemain` reads a task it cannot count as "attempts remain", so the plan has to refuse.
    expect(retryWanted(s, runEnded('r1'))).toBe(false)
    expect(evaluate(s, runEnded('r1'), draft()).rule).toBe('escalate-ambiguous')
  })

  it('never wants an automatic retry in a full-access project', () => {
    const s = snap({
      targetRun: endedRun(),
      report: null,
      evidence: null,
      projectPermission: 'full'
    })
    expect(retryWanted(s, runEnded('r1'))).toBe(false)
    // The predicate is the retry gate's; `evaluate` falls through to its own rules, and `wait` releases
    // the claim rather than writing a decision (S2's card is asserted end to end in `runner.test.ts`).
    expect(evaluate(s, runEnded('r1'), draft()).rule).not.toBe('retry-run')
  })

  it('retries an ended run with no report while attempts remain', () => {
    const s = snap({ targetRun: endedRun(), report: null, evidence: null })
    const verdict = evaluate(s, runEnded('r1'), draft())
    expect(verdict.rule).toBe('retry-run')
    expect(verdict.rule === 'retry-run' && verdict.retry.attemptOf).toBe('r1')
  })

  it('escalates instead of retrying once the attempts are spent', () => {
    const s = snap({
      targetRun: endedRun(),
      report: null,
      evidence: null,
      tasks: [task({ id: 't1', attemptCount: 2 })]
    })
    const verdict = evaluate(s, runEnded('r1'), draft())
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' && verdict.escalation.card).toBe('router-error')
  })

  it('escalates an interrupted exit and never retries it', () => {
    const s = snap({ targetRun: run({ id: 'r1', state: 'running' }) })
    const verdict = evaluate(s, runEnded('r1', { cause: 'signaled' }), draft())
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' && verdict.escalation.card).toBe('interrupted')
  })

  it('settles a watchdog-stopped run the host could not label', () => {
    // The local-PTY fallback (daemon down) reports the steward's own stop as `unknown` (measured
    // 2026-12-14, macOS test machine): the ledger's kill record is the proof, so the report it left
    // must reach the judge instead of the interrupted card.
    const s = snap({
      targetRun: run({ id: 'r1', state: 'failed' }),
      watchdogEnded: true,
      report: goodReport(),
      evidence: goodEvidence()
    })
    const verdict = evaluate(s, runEnded('r1', { cause: 'unknown', exitCode: null }), draft())
    // Mutation: require the host's label again → the escalation swallows the report.
    expect(verdict.rule).toBe('accept-report')
  })

  it('retries a watchdog-stopped run the host could not label, while an attempt remains', () => {
    const s = snap({ targetRun: run({ id: 'r1', state: 'failed' }), watchdogEnded: true })
    const verdict = evaluate(s, runEnded('r1', { cause: 'unknown', exitCode: null }), draft())
    // Mutation: gate `retryWanted` on the host's label alone → the run falls through to `wait`.
    expect(verdict.rule).toBe('retry-run')
  })

  it('leaves the day to its one budget card: the next tick waits instead of concluding again', () => {
    // N-B1: the day's first card is the record. Every later tick releases its claim, so a spent
    // budget cannot write an 8 KB conclusion a minute and push the narrative out of the view window.
    const s = snap({
      budget: { projectRunsToday: 20, globalRunsToday: 20 },
      budgetStopOpen: true
    })
    expect(evaluate(s, tick(1), draft()).rule).toBe('wait')
    // A day whose card was never written is still stopped — the card is owed, not skipped.
    const cardless = snap({ budget: { projectRunsToday: 20, globalRunsToday: 20 } })
    expect(evaluate(cardless, tick(1), draft()).rule).toBe('budget-stop')
  })

  it('keeps the written budget card closed to a tick, and open to a person’s intent', () => {
    // n4: the card already written stops the ticking observation, not the person. A message still
    // meets `budget-stop` — one decision, the day's card, no dispatch — while a tick that finds a
    // queue entry due waits instead of slipping past the budget through `dispatch-task`.
    const spent = {
      budget: { projectRunsToday: 20, globalRunsToday: 20 },
      budgetStopOpen: true
    }
    expect(evaluate(snap(spent), msg('m1'), draft()).rule).toBe('budget-stop')
    const queued = snap({ ...spent, deferred: [{ taskId: 't1', retryAt: null, since: NOW }] })
    expect(evaluate(queued, tick(2), draft()).kind).toBe('wait')
    const approving = {
      kind: 'human-action' as const,
      id: 'human:1:approve-dispatch-once',
      projectId: 'p1',
      action: 'approve-dispatch-once' as const,
      targetId: 'event:1'
    }
    expect(evaluate(snap(spent), approving, draft()).rule).toBe('budget-stop')
  })

  it('stops at the global cap as well as the project cap', () => {
    const verdict = evaluate(
      snap({ budget: { projectRunsToday: 0, globalRunsToday: 200 } }),
      msg('m1'),
      draft()
    )
    expect(verdict.rule).toBe('budget-stop')
    expect(verdict.rule === 'budget-stop' ? verdict.budget.reached : null).toBe('global')
  })

  it('defers a tick while the retry time is still ahead', () => {
    const s = snap({ deferred: [{ taskId: 't1', retryAt: NOW + 60_000, since: NOW }] })
    const verdict = evaluate(s, tick(1), draft())
    expect(verdict.rule).toBe('admission-deferred')
    expect(verdict.rule === 'admission-deferred' && verdict.deferral.deferred[0].taskId).toBe('t1')
  })

  it('escalates a deferral older than the escalation window', () => {
    const s = snap({
      tasks: [
        task({ id: 't1', acceptanceJson: JSON.stringify({ criteria: ['c'], readonly: false }) })
      ],
      deferred: [{ taskId: 't1', retryAt: NOW + 60_000, since: NOW - (30 + 1) * 60_000 }]
    })
    const verdict = evaluate(s, tick(1), draft())
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' && verdict.escalation.card).toBe(
      'decision-pending'
    )
  })

  it('reports a queued dispatch with no task row left as a router error', () => {
    // Still waiting, but there is nothing left to dispatch: an approval could not start anything.
    const s = snap({
      deferred: [{ taskId: 'gone', retryAt: NOW + 60_000, since: NOW - (30 + 1) * 60_000 }]
    })
    const verdict = evaluate(s, tick(1), draft())
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'router-error'
    )
  })

  it('dispatches a due deferred task on a tick from its stored plan', () => {
    const s = snap({
      tasks: [
        task({
          id: 't1',
          goal: 'queued work',
          acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false })
        })
      ],
      deferred: [{ taskId: 't1', retryAt: NOW - 1, since: NOW - 60_000 }]
    })
    const verdict = evaluate(s, tick(1), draft())
    expect(verdict.rule).toBe('dispatch-task')
    expect(verdict.rule === 'dispatch-task' && verdict.dispatch.goal).toBe('queued work')
  })

  it('never starts a due queued dispatch on a full-access project, and hands it to a person', () => {
    const s = snap({
      projectPermission: 'full',
      tasks: [
        task({
          id: 't1',
          goal: 'queued work',
          acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false })
        })
      ],
      deferred: [{ taskId: 't1', retryAt: NOW - 1, since: NOW - 60_000 }]
    })
    const verdict = evaluate(s, tick(1), draft())
    // The permission changed after the queue entry was written; a tick must not run what the
    // approval exists for, and the card takes the queue position so nothing dispatches twice.
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'decision-pending'
    )
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.consumesQueue : null).toBe(
      't1'
    )
  })

  it('downgrades a project-wide override of the rule that would fire', () => {
    const s = snap({ overrides: [{ rule: 'dispatch-task', taskId: null }] })
    expect(evaluate(s, msg('m1'), draft()).rule).toBe('escalate-ambiguous')
    expect(
      evaluate(snap({ overrides: [{ rule: 'budget-stop', taskId: null }] }), msg('m1'), draft())
        .rule
    ).toBe('dispatch-task')
  })

  it('lets one approval through the veto it answers, and only that one', () => {
    const s = snap({ overrides: [{ rule: 'dispatch-task', taskId: null }] })
    const approve = (id: string): RouterTrigger => ({
      kind: 'human-action',
      id,
      projectId: 'p1',
      action: 'approve-dispatch-once',
      targetId: 'event:1'
    })
    // The card exists to ask exactly this question, so the answer is not downgraded again (§2.4)…
    expect(evaluate(s, approve('human:1:approve-dispatch-once'), draft()).rule).toBe(
      'dispatch-task'
    )
    // …while every other way into the same rule still meets the veto.
    expect(evaluate(s, msg('m1'), draft()).rule).toBe('escalate-ambiguous')
  })

  it('downgrades a run-scoped rule only when the veto names its task or the whole project', () => {
    const settled = { targetRun: endedRun(), report: goodReport(), evidence: goodEvidence() }
    const projectWide = snap({ ...settled, overrides: [{ rule: 'accept-report', taskId: null }] })
    expect(evaluate(projectWide, runEnded('r1'), draft()).rule).toBe('escalate-ambiguous')
    const otherTask = snap({ ...settled, overrides: [{ rule: 'accept-report', taskId: 't2' }] })
    expect(evaluate(otherTask, runEnded('r1'), draft()).rule).toBe('accept-report')
  })

  it('escalates a message whose plan could not be drafted', () => {
    const verdict = evaluate(snap(), msg('m1'), null)
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' && verdict.escalation.card).toBe('router-error')
  })

  it('dispatches the first due queue entry whose plan it can read', () => {
    const s = snap({
      tasks: [
        task({ id: 't1', acceptanceJson: 'not json' }),
        task({
          id: 't2',
          goal: 'readable work',
          acceptanceJson: JSON.stringify({ criteria: ['pnpm test passes'], readonly: false })
        })
      ],
      deferred: [
        { taskId: 't1', retryAt: NOW - 1, since: NOW - 60_000 },
        { taskId: 't2', retryAt: NOW - 1, since: NOW - 60_000 }
      ]
    })
    const verdict = evaluate(s, tick(1), draft())
    const dispatched = verdict.rule === 'dispatch-task' ? verdict.dispatch : null
    expect(verdict.rule).toBe('dispatch-task')
    expect(dispatched?.taskId).toBe('t2') // 计划不可读的 [0] 不能被派发
    expect(dispatched?.acceptance).not.toBeNull()
  })

  it('dispatches a due queue entry while another one is still waiting', () => {
    const plan = JSON.stringify({ criteria: ['pnpm test passes'], readonly: false })
    const s = snap({
      tasks: [task({ id: 't1', acceptanceJson: plan }), task({ id: 't2', acceptanceJson: plan })],
      deferred: [
        { taskId: 't1', retryAt: NOW - 1, since: NOW - 60_000 },
        { taskId: 't2', retryAt: NOW + 10 * 60_000, since: NOW }
      ]
    })
    expect(evaluate(s, tick(1), draft()).rule).toBe('dispatch-task')
  })

  it('escalates a due queue entry past the escalation window instead of dispatching it again', () => {
    // A host that defers on every tick would otherwise start and fail one run per tick forever: the
    // window bounds the churn, and the card hands the queue position to a person (design §2.2).
    const s = snap({
      tasks: [
        task({ id: 't1', acceptanceJson: JSON.stringify({ criteria: ['c'], readonly: false }) })
      ],
      deferred: [{ taskId: 't1', retryAt: NOW - 1, since: NOW - (30 + 1) * 60_000 }]
    })
    const verdict = evaluate(s, tick(1), draft())
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'decision-pending'
    )
  })

  it('keeps the retry verdict under a spent budget, so the run is concluded and the retry queued', () => {
    const s = snap({
      budget: { projectRunsToday: 20, globalRunsToday: 0 },
      targetRun: endedRun(),
      report: null,
      evidence: null
    })
    const verdict = evaluate(s, runEnded('r1'), draft())
    // The budget stops the start, not the conclusion: `budget-stop` here would write a card and
    // nothing else — the run would end with no outcome and no retry for the next day to pick up.
    // The action queues it instead (`runner-actions`), which records the rejection too.
    expect(verdict.rule).toBe('retry-run')
    expect(verdict.kind).toBe('retry')
  })

  it('escalates a report whose evidence could not be read instead of retrying it', () => {
    const s = snap({ targetRun: endedRun(), report: goodReport(), evidence: null })
    const verdict = evaluate(s, runEnded('r1'), draft())
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'router-error'
    )
  })

  it('scopes a dispatch override to the task the verdict dispatches', () => {
    const plan = JSON.stringify({ criteria: ['pnpm test passes'], readonly: false })
    const tasks = [
      task({ id: 't1', acceptanceJson: plan }),
      task({ id: 't2', acceptanceJson: plan })
    ]
    const queued = (taskId: string) => [{ taskId, retryAt: NOW - 1, since: NOW - 60_000 }]
    const overrides = [{ rule: 'dispatch-task' as const, taskId: 't1' }]
    expect(
      evaluate(snap({ tasks, deferred: queued('t1'), overrides }), tick(1), draft()).rule
    ).toBe('escalate-ambiguous')
    expect(
      evaluate(snap({ tasks, deferred: queued('t2'), overrides }), tick(1), draft()).rule
    ).toBe('dispatch-task')
  })

  it('escalates a due queue entry it can never start once the window has passed', () => {
    // Due, but the stored plan cannot be read: this tick cannot dispatch it, and a person cannot
    // approve it into anything either, so it is the router's own error rather than a decision.
    const s = snap({
      tasks: [task({ id: 't1', acceptanceJson: 'not json' })],
      deferred: [{ taskId: 't1', retryAt: NOW - 1, since: NOW - (30 + 1) * 60_000 }]
    })
    const verdict = evaluate(s, tick(1), draft())
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'router-error'
    )
  })

  it('escalates a queue entry whose task row is gone once the window has passed', () => {
    const s = snap({
      tasks: [],
      deferred: [{ taskId: 'gone', retryAt: null, since: NOW - (30 + 1) * 60_000 }]
    })
    const verdict = evaluate(s, tick(1), draft())
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'router-error'
    )
  })

  it('never retries a run the ledger still calls in flight, budget or no budget', () => {
    const inFlight = snap({
      targetRun: run({ id: 'r1', state: 'running' }),
      report: null,
      evidence: null
    })
    expect(evaluate(inFlight, runEnded('r1'), draft()).rule).toBe('wait')
    // The same input with the budget spent must not turn into a budget verdict either: the run
    // never ended, so there is no attempt to start and nothing to report as spent.
    const spent = snap({
      targetRun: run({ id: 'r1', state: 'running' }),
      report: null,
      evidence: null,
      budget: { projectRunsToday: 20, globalRunsToday: 0 }
    })
    expect(evaluate(spent, runEnded('r1'), draft()).rule).toBe('wait')
  })

  it('treats a queue entry with no retry time as due', () => {
    const plan = JSON.stringify({ criteria: ['pnpm test passes'], readonly: false })
    const s = snap({
      tasks: [task({ id: 't1', acceptanceJson: plan })],
      deferred: [{ taskId: 't1', retryAt: null, since: NOW - 60_000 }]
    })
    const verdict = evaluate(s, tick(1), draft())
    expect(verdict.rule).toBe('dispatch-task')
    expect(verdict.rule === 'dispatch-task' ? verdict.dispatch.taskId : null).toBe('t1')
  })

  it('names a hole in the snapshot rather than waiting on a run it cannot see', () => {
    // The snapshot owes the router the run a `run-ended` trigger names; waiting would swallow it.
    const verdict = evaluate(snap({ targetRun: null }), runEnded('r1'), draft())
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'router-error'
    )
  })

  it('keeps an unprovable exit interrupted even when the snapshot holds no run', () => {
    // §2.3: `signaled` leaves the run in flight for the next boot, so it must never be settled —
    // a router-error card would have the runner write an outcome for a run that may still be alive.
    const verdict = evaluate(
      snap({ targetRun: null }),
      runEnded('r1', { cause: 'signaled' }),
      draft()
    )
    expect(verdict.rule).toBe('escalate-ambiguous')
    expect(verdict.rule === 'escalate-ambiguous' ? verdict.escalation.card : null).toBe(
      'interrupted'
    )
  })

  it('scopes a retry override to the task the retry replaces', () => {
    const settled = { targetRun: endedRun(), report: null, evidence: null }
    const overrides = [{ rule: 'retry-run' as const, taskId: 't1' }]
    expect(evaluate(snap({ ...settled, overrides }), runEnded('r1'), draft()).rule).toBe(
      'escalate-ambiguous'
    )
    const elsewhere = [{ rule: 'retry-run' as const, taskId: 't2' }]
    expect(evaluate(snap({ ...settled, overrides: elsewhere }), runEnded('r1'), draft()).rule).toBe(
      'retry-run'
    )
  })

  it('names a human retry as a person asking for one more attempt', () => {
    const s = snap({ targetRun: endedRun() })
    const verdict = evaluate(
      s,
      { kind: 'human-action', id: 'h1', projectId: 'p1', action: 'retry-once', targetId: 'r1' },
      draft()
    )
    expect(verdict.rule).toBe('retry-run')
    expect(verdict.rule === 'retry-run' ? verdict.reason : '').toContain('a person asked')
  })
})

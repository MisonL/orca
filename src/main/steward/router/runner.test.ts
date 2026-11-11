import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { stewardReportPath, type DispatchTaskInput } from '../dispatch/dispatch-plan'
import { openLedger, type LedgerStore } from '../ledger/store'
import { createRouterRunner, type RouterDeps } from './runner'
import type { DraftPlan } from './rules'
import { buildSnapshot } from './snapshot'

/**
 * The router loop end to end (design §2.1, §2.2, §2.4, §5): claim a trigger, judge from a real
 * snapshot of a real ledger, act, settle. The only doubles are the four things the loop does not own —
 * the plan/acceptance sessions, the dispatch that starts a process, and the terminal stop.
 */

const NOW = 1_700_000_000_000

let store: LedgerStore
let dispatched: DispatchTaskInput[]
let stopRun: (runId: string) => Promise<'stopped' | 'already-ended' | 'failed'>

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

/** A fresh ledger on its own file: the seeding helpers and the runner share one connection. */
function makeStore(): LedgerStore {
  const ledger = openLedger(join(temporaryDirectory('steward-runner-'), 'ledger.db'))
  openStores.push(ledger)
  return ledger
}

const draft = (over: Partial<DraftPlan> = {}): DraftPlan => ({
  goal: 'fix the build',
  acceptance: { criteria: ['pnpm test passes'], readonly: false },
  agent: 'claude',
  ...over
})

const msg = (id: string, over: { text?: string } = {}): RouterTrigger => ({
  kind: 'message',
  id,
  projectId: 'p1',
  text: over.text ?? 'fix the build'
})

const tick = (minute: number): RouterTrigger => ({
  kind: 'tick',
  id: `tick:p1:${minute}`,
  projectId: 'p1',
  now: NOW + minute * 60_000
})

function seedProject(permissionLevel: 'standard' | 'restricted' | 'full' = 'standard'): void {
  store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel })
}

/** The project's one task, counted as if its first attempt already ran (`attemptCount` 1). */
function seedTask(target: LedgerStore, attemptCount = 1): void {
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
function seedRunningRun(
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

/** `n` runs started today, one per id: only the budget counts them. */
function seedRunsToday(target: LedgerStore, count: number): void {
  seedTask(target, 1)
  for (let index = 0; index < count; index += 1) {
    target.startRun({
      id: `today-${String(index)}`,
      taskId: 't1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w'
    })
  }
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
}

/**
 * A run whose exit is provable is an ended row; `signaled`/`unknown` leave it in flight, exactly as
 * M1 does. Neither writes a report, so the judge rejects it.
 */
function seedEndedRun(runId: string, cause: string | null): void {
  // A trigger may be delivered twice in one test; the row is a fixture, so seeding it is idempotent.
  if (store.getRun(runId) !== null) {
    return
  }
  seedTask(store, 1)
  store.startRun({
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
  store.appendEvent({ runId, kind: 'prompt', payload: '{}', at: NOW })
  if (cause === 'exited' || cause === 'operator_close') {
    store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
  }
}

/**
 * An ended run whose evidence is acceptable: a real repository with one committed change, one
 * `command` event and a report file naming this run. This is the only seed that can pass the judge;
 * `reportCommands` overrides what the report claims, which is how a refusal is seeded.
 */
function seedPassingRun(
  runId: string,
  reportCommands: { command: string; exitCode: number }[] = [{ command: 'pnpm test', exitCode: 0 }]
): void {
  seedTask(store, 1)
  const repo = temporaryDirectory('steward-runner-repo-')
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'steward@example.test'])
  git(repo, ['config', 'user.name', 'Steward Test'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(repo, 'seed.ts'), '0\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-q', '-m', 'seed'])
  store.startRun({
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
  store.appendEvent({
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
  store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
}

/** The trigger for a run that ended, seeding the row (and the evidence) its shape implies. */
function runEnded(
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
function seedCard(input: {
  runId: string
  kind: 'evidence-passed' | 'router-error' | 'interrupted'
}): {
  eventId: number
  decisionId: number
} {
  const claim = store.claimTrigger({
    projectId: 'p1',
    taskId: 't1',
    runId: input.runId,
    triggerId: `seed-card:${input.kind}:${input.runId}`,
    inputJson: '{}'
  })
  store.settleDecision(claim.id, {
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
  store.appendProjectEventOnce({
    projectId: 'p1',
    kind: input.kind,
    dedupeKey: key,
    runId: input.runId,
    taskId: 't1',
    payload: JSON.stringify({ detail: 'a seeded card' })
  })
  const card = store.listProjectEvents('p1').find((event) => event.dedupeKey === key)
  if (card === undefined) {
    throw new Error('the seeded card is missing')
  }
  return { eventId: card.id, decisionId: claim.id }
}

const makeRunner = (over: Partial<RouterDeps> = {}) => {
  store = makeStore()
  dispatched = []
  stopRun = vi.fn(async () => 'stopped' as const)
  return createRouterRunner({
    store,
    snapshot: (trigger) => buildSnapshot(store, trigger, NOW),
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
      dispatched.push(input)
      const { runId } = store.beginAttemptRun({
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
      store.attachLaunchPty(runId, 'pty-9')
      return {
        ok: true,
        runId,
        ptyId: 'pty-9',
        permission: { requested: input.permission, effective: 'default', enforced: false }
      }
    },
    stopRun,
    ...over
  })
}

describe('router runner', () => {
  it('delivers the same trigger twice and produces one run and one decision', async () => {
    const r = makeRunner()
    await Promise.all([r.submit(msg('m1')), r.submit(msg('m1'))])
    expect(store.listRuns()).toHaveLength(1)
    expect(store.listDecisions().filter((d) => d.triggerId === 'm1')).toHaveLength(1)
    // The race is lost inside the ledger, not by luck: without the queue the losing submit would
    // dispatch again and its failure would land in the catch, where counting runs cannot see it.
    expect(dispatched).toHaveLength(1)
  })

  it('re-does a pending claim whose action never happened', async () => {
    const r = makeRunner()
    store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'm1',
      inputJson: '{}'
    })
    await r.submit(msg('m1'))
    expect(store.listRuns()).toHaveLength(1)
    expect(store.listDecisions().find((d) => d.triggerId === 'm1')?.stage).toBe('applied')
  })

  it('does not re-dispatch a decided claim whose run exists', async () => {
    const r = makeRunner()
    await r.submit(msg('m1'))
    const n = store.listRuns().length
    await r.submit(msg('m1'))
    expect(store.listRuns()).toHaveLength(n)
  })

  it('a pending claim whose run already exists is completed instead of re-dispatched', async () => {
    const r = makeRunner()
    const c = store.claimTrigger({
      projectId: 'p1',
      taskId: null,
      runId: null,
      triggerId: 'm1',
      inputJson: '{}'
    })
    store.beginAttemptRun({
      decisionId: c.id,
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
    await r.submit(msg('m1'))
    expect(store.listRuns()).toHaveLength(1)
    expect(store.getDecision(c.id)?.stage).toBe('applied')
  })

  it('rejects a run, records outcome rejected, and points the next attempt at it', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1'))
    expect(store.getOutcome('r1')?.outcome).toBe('rejected')
    expect(dispatched.at(-1)).toMatchObject({ attemptOf: 'r1' })
    expect(store.listTasks()[0].attemptCount).toBe(2)
  })

  it('queues the retry of a rejection instead of starting it over a spent budget', async () => {
    const r = makeRunner()
    seedRunsToday(store, 20)
    // Real evidence, but the report claims a command the ledger never recorded: the run is refused.
    seedPassingRun('r1', [{ command: 'pnpm build', exitCode: 0 }])
    await r.submit(runEnded('r1'))
    expect(store.getOutcome('r1')?.outcome).toBe('rejected')
    // Settlement happens over a spent budget; the replacement start does not (design §5).
    expect(dispatched).toHaveLength(0)
    expect(store.listDecisions().at(-1)).toMatchObject({
      stage: 'applied',
      // One conclusion: the judgement that fired was the settlement, and the queue it could not
      // start from rides in the same produced record.
      rule: 'accept-report',
      verdict: { kind: 'accept' },
      produced: { outcome: 'rejected', taskId: 't1', retryAt: null, attemptOf: 'r1' }
    })
    expect(buildSnapshot(store, tick(1), NOW).deferred).toMatchObject([
      { taskId: 't1', retryAt: null, attemptOf: 'r1' }
    ])
  })

  it('starts a queued retry as the successor of the run it replaces', async () => {
    const r = makeRunner()
    seedTask(store, 1)
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'seed-retry-queue',
      inputJson: '{}'
    })
    store.settleDecision(claim.id, {
      rule: 'admission-deferred',
      verdictKind: 'defer',
      reason: '',
      producedJson: JSON.stringify({ taskId: 't1', retryAt: null, attemptOf: 'r0' }),
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    await r.submit(tick(1))
    expect(dispatched).toHaveLength(1)
    // The queued attempt is still the successor of the run it replaces (design §2.2).
    expect(dispatched[0]).toMatchObject({ taskId: 't1', attemptOf: 'r0' })
  })

  it('escalates an overdue queue entry once, with its plan, and leaves the queue', async () => {
    const later = Date.now() + 31 * 60_000
    const r = makeRunner({ snapshot: (t) => buildSnapshot(store, t, later) })
    seedTask(store, 1)
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'seed-deferral',
      inputJson: '{}'
    })
    store.settleDecision(claim.id, {
      rule: 'admission-deferred',
      verdictKind: 'defer',
      reason: '',
      producedJson: JSON.stringify({ taskId: 't1', retryAt: null, attemptOf: 'r0' }),
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    await r.submit({ kind: 'tick', id: 'tick:p1:1', projectId: 'p1', now: later })
    const cards = store.listProjectEvents('p1').filter((e) => e.kind === 'decision-pending')
    expect(cards).toHaveLength(1)
    // The queue position is handed to a person, not left for the next tick to escalate again.
    expect(buildSnapshot(store, tick(1), later).deferred).toHaveLength(0)
    expect(store.listDecisions().at(-1)?.produced).toMatchObject({
      taskId: 't1',
      consumedQueue: 't1'
    })
    expect(JSON.parse(cards[0].payload)).toMatchObject({ plan: { goal: 'g', agent: 'claude' } })
    await r.submit({ kind: 'tick', id: 'tick:p1:2', projectId: 'p1', now: later + 60_000 })
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'decision-pending')).toHaveLength(
      1
    )
    // "Approve this one" is an answer the card can carry out: its plan is the task's stored plan,
    // and the attempt it starts is still the successor of the run the queue was replacing (§2.2).
    await r.handleHumanAction({
      action: 'approve-dispatch-once',
      targetId: `event:${String(cards[0].id)}`
    })
    expect(dispatched.at(-1)).toMatchObject({
      taskId: 't1',
      goal: 'g',
      attemptOf: 'r0',
      acceptance: { criteria: ['pnpm test passes'], readonly: false }
    })
  })

  it('lets "approve this once" dispatch the rule a person vetoed', async () => {
    const later = Date.now() + 31 * 60_000
    const r = makeRunner({ snapshot: (t) => buildSnapshot(store, t, later) })
    seedTask(store, 1)
    store.appendOverride({ projectId: 'p1', rule: 'dispatch-task', taskId: 't1' })
    const claim = store.claimTrigger({
      projectId: 'p1',
      taskId: 't1',
      runId: null,
      triggerId: 'seed-vetoed-deferral',
      inputJson: '{}'
    })
    store.settleDecision(claim.id, {
      rule: 'admission-deferred',
      verdictKind: 'defer',
      reason: '',
      producedJson: JSON.stringify({ taskId: 't1', retryAt: null }),
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    })
    await r.submit({ kind: 'tick', id: 'tick:p1:1', projectId: 'p1', now: later })
    const card = store.listProjectEvents('p1').find((e) => e.kind === 'decision-pending')
    await r.handleHumanAction({
      action: 'approve-dispatch-once',
      targetId: `event:${String(card?.id)}`
    })
    // The veto stops the rule running by itself; the approval is exactly the exception the card
    // asks for, and the decision says so instead of looking like the veto never held (§2.4).
    expect(dispatched).toHaveLength(1)
    expect(store.listDecisions().at(-1)).toMatchObject({
      rule: 'dispatch-task',
      produced: { overrideBypassed: true }
    })
  })

  it('does not record a bypass when no rule was vetoed', async () => {
    const r = makeRunner()
    seedProject('full')
    await r.submit(msg('m6'))
    const card = store.listProjectEvents('p1').find((e) => e.kind === 'decision-pending')
    await r.handleHumanAction({
      action: 'approve-dispatch-once',
      targetId: `event:${String(card?.id)}`
    })
    // The flag means "a person spent the exception a veto offers"; a plain approval has no exception
    // to spend, and writing it anyway would make the replay claim a bypass that never happened.
    expect(store.listDecisions().at(-1)?.produced).not.toHaveProperty('overrideBypassed')
  })

  it('refuses redo-output on a card about a run that is still in flight', async () => {
    const r = makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    const card = seedCard({ runId: 'r1', kind: 'interrupted' })
    await expect(
      r.handleHumanAction({ action: 'redo-output', targetId: `event:${String(card.eventId)}` })
    ).rejects.toThrow(/not evidence-passed/)
    // A `rejected` outcome here would leave the run in flight with a conclusion M1 cannot verify.
    expect(store.getOutcome('r1')).toBeNull()
  })

  it('spends the retry budget once and then escalates exactly one card', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1'))
    await r.submit(runEnded('r2'))
    await r.submit(runEnded('r2'))
    expect(store.getOutcome('r2')?.outcome).toBe('failed')
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')).toHaveLength(1)
    expect(store.getRun('r2')?.state).not.toBe('needs-human')
  })

  it('a passing acceptance records evidence-passed and never accepted', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1', { passing: true }))
    expect(store.getOutcome('r1')?.outcome).toBe('evidence-passed')
    expect(store.isTaskAccepted('t1')).toBe(false)
  })

  it('a run finished by the PTY alone is not complete', () => {
    makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    store.finishRun('r1', 'finished', Date.now(), {
      kind: 'finished',
      payload: '{}',
      at: Date.now()
    })
    expect(store.isTaskAccepted('t1')).toBe(false)
  })

  it('operator_close without a report records not-verified, not interrupted', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1', { cause: 'operator_close', exitCode: 0 }))
    expect(store.getOutcome('r1')?.outcome).toBe('not-verified')
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'router-error')).toHaveLength(1)
    expect(store.listProjectEvents('p1').map((e) => e.kind)).not.toContain('interrupted')
  })

  it('signaled exits record no outcome and leave the run recoverable', async () => {
    const r = makeRunner()
    await r.submit(runEnded('r1', { cause: 'signaled', exitCode: null }))
    expect(store.getOutcome('r1')).toBeNull()
    expect(store.getRun('r1')?.state).toBe('running')
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'interrupted')).toHaveLength(1)
    expect(dispatched).toHaveLength(0)
  })

  it('accept-output writes accepted and the accept decision in one commit', async () => {
    const r = makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    store.finishRun('r1', 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
    const card = seedCard({ runId: 'r1', kind: 'evidence-passed' })
    // The run's own conclusion is what a person is answering: only `evidence-passed` may be accepted.
    store.settleAcceptance({
      decisionId: card.decisionId,
      outcome: {
        runId: 'r1',
        taskId: 't1',
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: NOW
      }
    })
    await r.handleHumanAction({
      action: 'accept-output',
      targetId: `event:${String(card.eventId)}`,
      decisionId: card.decisionId
    })
    expect(store.getOutcome('r1')?.outcome).toBe('accepted')
    expect(store.getDecision(card.decisionId)).toMatchObject({
      stage: 'applied',
      verdict: { kind: 'accept' }
    })
    // The answer is recorded where a person's answers live, and the card is consumed by it.
    expect(store.listProjectEvents('p1').find((e) => e.id === card.eventId)?.handled).toBe(true)
    expect(store.listEvents('r1').filter((event) => event.kind === 'human-action')).toHaveLength(1)
  })

  it('refuses accept-output for a run that has not ended', async () => {
    const r = makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    const card = seedCard({ runId: 'r1', kind: 'evidence-passed' })
    await expect(
      r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(card.eventId)}` })
    ).rejects.toThrow(/has not ended/)
    expect(store.getOutcome('r1')).toBeNull()
    expect(store.listProjectEvents('p1').find((e) => e.id === card.eventId)?.handled).toBe(false)
  })

  it('refuses accept-output on a card that is not the evidence-passed one', async () => {
    const r = makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    store.finishRun('r1', 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
    const passed = seedCard({ runId: 'r1', kind: 'evidence-passed' })
    store.settleAcceptance({
      decisionId: passed.decisionId,
      outcome: {
        runId: 'r1',
        taskId: 't1',
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: NOW
      }
    })
    // An older card for the same run must not be the one that closes it: answering it would leave
    // the evidence-passed card asking for an answer nobody can give twice.
    const stale = seedCard({ runId: 'r1', kind: 'interrupted' })
    await expect(
      r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(stale.eventId)}` })
    ).rejects.toThrow(/not evidence-passed/)
    expect(store.listProjectEvents('p1').find((e) => e.id === stale.eventId)?.handled).toBe(false)
    expect(store.getOutcome('r1')?.outcome).toBe('evidence-passed')
  })

  it('refuses accept-output on a wrong-kind card before it looks for the card run', async () => {
    const r = makeRunner()
    // A card with no run at all: if the kind check came second, the error would be about the run.
    store.appendProjectEventOnce({
      projectId: 'p1',
      kind: 'budget-stop',
      dedupeKey: 'budget:p1:test',
      payload: '{}'
    })
    const budget = store.listProjectEvents('p1').find((e) => e.kind === 'budget-stop')
    await expect(
      r.handleHumanAction({
        action: 'accept-output',
        targetId: `event:${String(budget?.id)}`
      })
    ).rejects.toThrow(/it is a budget-stop card/)
  })

  it('refuses accept-output for a run whose evidence has not passed', async () => {
    const r = makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    store.finishRun('r1', 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
    const card = seedCard({ runId: 'r1', kind: 'evidence-passed' })
    await expect(
      r.handleHumanAction({ action: 'accept-output', targetId: `event:${String(card.eventId)}` })
    ).rejects.toThrow(/evidence has not passed/)
    expect(store.getOutcome('r1')).toBeNull()
  })

  it('writes one decision-pending card for an ambiguous message and dedupes on redelivery', async () => {
    const r = makeRunner()
    await r.submit(msg('m2', { text: '' }))
    await r.submit(msg('m2', { text: '' }))
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'decision-pending')).toHaveLength(
      1
    )
  })

  it('records every decision including waits with a triggerId and stage applied', async () => {
    const r = makeRunner()
    await r.submit({ kind: 'tick', id: 'tick:p1:1', projectId: 'p1', now: 1 })
    const last = store.listDecisions().at(-1)
    expect(last).toMatchObject({ rule: 'wait', stage: 'applied', triggerId: 'tick:p1:1' })
  })

  it('writes exactly one budget-stop card when the project run budget is spent, across ticks', async () => {
    const r = makeRunner()
    seedRunsToday(store, 20)
    await r.submit(tick(1))
    await r.submit(tick(2))
    expect(store.listProjectEvents('p1').filter((e) => e.kind === 'budget-stop')).toHaveLength(1)
    expect(dispatched).toHaveLength(0)
  })

  it('a stop-run on a live run kills the terminal and marks it needs-human', async () => {
    const r = makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    await r.handleHumanAction({ action: 'stop-run', targetId: 'r1' })
    expect(stopRun).toHaveBeenCalledWith('r1')
    expect(store.getRun('r1')?.state).toBe('needs-human')
  })

  it('a stop-run on an ended run is refused without changing state', async () => {
    const r = makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    store.finishRun('r1', 'finished', Date.now(), {
      kind: 'finished',
      payload: '{}',
      at: Date.now()
    })
    await r.handleHumanAction({ action: 'stop-run', targetId: 'r1' })
    expect(stopRun).not.toHaveBeenCalled()
    expect(store.getRun('r1')?.state).toBe('finished')
  })

  it('acknowledge consumes the card without concluding anything about the run', async () => {
    const r = makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    const card = seedCard({ runId: 'r1', kind: 'router-error' })
    await r.handleHumanAction({ action: 'acknowledge', targetId: `event:${String(card.eventId)}` })
    const events = store.listProjectEvents('p1')
    expect(events.find((e) => e.id === card.eventId)?.handled).toBe(true)
    expect(store.getOutcome('r1')).toBeNull()
    expect(dispatched).toHaveLength(0)
  })

  it('retry-once consumes the card and starts one more attempt at the run it names', async () => {
    const r = makeRunner()
    runEnded('r1')
    const card = seedCard({ runId: 'r1', kind: 'router-error' })
    await r.handleHumanAction({ action: 'retry-once', targetId: `event:${String(card.eventId)}` })
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]).toMatchObject({ attemptOf: 'r1', taskId: 't1' })
    expect(store.listProjectEvents('p1').find((e) => e.id === card.eventId)?.handled).toBe(true)
  })

  it('approve-dispatch-once dispatches the plan the card carries, not a fresh draft', async () => {
    const r = makeRunner()
    seedProject('full')
    await r.submit(msg('m3'))
    expect(dispatched).toHaveLength(0)
    const card = store.listProjectEvents('p1').find((e) => e.kind === 'decision-pending')
    await r.handleHumanAction({
      action: 'approve-dispatch-once',
      targetId: `event:${String(card?.id)}`
    })
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]).toMatchObject({
      goal: 'fix the build',
      acceptance: { criteria: ['pnpm test passes'], readonly: false }
    })
    expect(store.listProjectEvents('p1').find((e) => e.id === card?.id)?.handled).toBe(true)
  })

  it('reject-dispatch vetoes the dispatch rule for the task and closes the card', async () => {
    const r = makeRunner()
    seedProject('full')
    await r.submit(msg('m4'))
    const card = store.listProjectEvents('p1').find((e) => e.kind === 'decision-pending')
    await r.handleHumanAction({
      action: 'reject-dispatch',
      targetId: `event:${String(card?.id)}`
    })
    expect(store.listOverrides('p1')).toMatchObject([{ rule: 'dispatch-task' }])
    expect(store.listProjectEvents('p1').find((e) => e.id === card?.id)?.handled).toBe(true)
  })

  it('reject-dispatch records the answer on a card that has a run, vetoing the retry it offered', async () => {
    const r = makeRunner()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    const card = seedCard({ runId: 'r1', kind: 'router-error' })
    await r.handleHumanAction({
      action: 'reject-dispatch',
      targetId: `event:${String(card.eventId)}`
    })
    // One commit: the veto, the closed card and the answer event all landed together (design §2.4).
    // A failure card's "give up" stops the task being retried, not the next dispatch: §2.4 says so.
    expect(store.listOverrides('p1')).toEqual([
      expect.objectContaining({ rule: 'retry-run', taskId: 't1' })
    ])
    expect(store.listProjectEvents('p1').find((e) => e.id === card.eventId)?.handled).toBe(true)
    expect(store.listEvents('r1').map((e) => e.kind)).toContain('human-action')
  })

  it('redo-output rejects the old run with the feedback and dispatches the next attempt', async () => {
    const r = makeRunner()
    runEnded('r1')
    const card = seedCard({ runId: 'r1', kind: 'evidence-passed' })
    await r.handleHumanAction({
      action: 'redo-output',
      targetId: `event:${String(card.eventId)}`,
      decisionId: card.decisionId,
      feedback: 'the retry never ran'
    })
    expect(store.getOutcome('r1')).toMatchObject({
      outcome: 'rejected',
      decidedBy: 'human:redo-output'
    })
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0].goal).toContain('the retry never ran')
    expect(dispatched[0]).toMatchObject({ attemptOf: 'r1' })
  })
})

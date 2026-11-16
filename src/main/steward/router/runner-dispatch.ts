import { randomUUID } from 'node:crypto'
import type { RouterRule, RouterTrigger, StewardRunOutcome } from '../../../shared/steward-m3-types'
import type { DispatchAcceptance, DispatchTaskInput } from '../dispatch/dispatch-plan'
import type { DispatchDeferral, DispatchResult } from '../dispatch/dispatch-task'
import type { LedgerStore } from '../ledger/store'
import { ensureTaskWorkspace } from '../worktree/per-task-worktree'
import { readGitText, readResultSha } from './git-evidence'
import { planOf, queueRetryAt, vetoed, type DispatchIntent } from './rules'
import type { ActionContext, SubmitOutcome } from './runner-context'
import { queueRetry } from './runner-actions'
import { fencedBlock } from './untrusted-fence'

/**
 * Starting one attempt (design §2.2): turn a verdict's dispatch intent into the one input the dispatch
 * takes, then record what the host answered. Nothing here judges; the intent already carries the
 * permission and the plan, and the runner only fills what the ledger knows (the task id it allocates,
 * the workspace, the base commit).
 */

/** One dispatch, resolved against the ledger: what the record will quote and what the host is told. */
type PlannedDispatch = {
  input: DispatchTaskInput
  taskId: string
  goal: string
  acceptance: DispatchAcceptance
  worktreeId: string
}

/**
 * Start one attempt and record the outcome of asking. A plan this loop cannot complete (no task row
 * for a retry, no goal, no criteria) escalates instead of dispatching something nobody described.
 */
export async function startAttempt(
  ctx: ActionContext,
  intent: DispatchIntent,
  rule: RouterRule,
  reason: string,
  outcome?: StewardRunOutcome
): Promise<SubmitOutcome> {
  // The pause gate, before anything is planned: whichever rule asked (a message, a tick, a retry a
  // person answered), no new attempt starts while the switch is on. It lives here, and not in a
  // rule's `applies`, because `retry-run` answers "is a retry wanted" — gating there would trade the
  // ended run's rejection for nothing at all (C-M4-23).
  const gate = startGate(ctx)
  if (gate !== null) {
    return holdAttempt(ctx, intent, rule, reason, gate)
  }
  const planned = planDispatch(ctx, intent, rule)
  if (planned === null) {
    return ctx.fail(
      'the dispatch has no complete plan to run (its task, goal or acceptance criteria are missing)',
      null,
      intent.taskId
    )
  }
  const result = await ctx.deps.dispatch(planned.input)
  return recordDispatch(ctx, rule, reason, planned, result, outcome)
}

/** Why a new attempt may not start now: a pause, or a transition mode that holds work back. */
type StartGate =
  | { kind: 'global-pause'; until: number | null }
  | { kind: 'project-pause' }
  | { kind: 'transition' }

/**
 * The one place a new attempt is refused *before* it is planned (M4 §8.2, C-M4-23). Both pauses are
 * read from the snapshot the judgement used, so what stopped the attempt is the same instant the
 * decision records.
 */
function startGate(ctx: ActionContext): StartGate | null {
  const paused = ctx.snapshot.paused
  if (paused.global) {
    return { kind: 'global-pause', until: paused.globalUntil }
  }
  if (paused.project) {
    return { kind: 'project-pause' }
  }
  return null
}

/**
 * A start the gate held: the retry keeps a queue position due when the pause ends (so it is not
 * lost), and the ended run it replaces is still concluded as rejected. Anything that is not a retry
 * has nothing to queue — a message or an approval already carries its own plan — so the decision
 * records the refusal and the person's next attempt after the resume is a fresh trigger.
 */
function holdAttempt(
  ctx: ActionContext,
  intent: DispatchIntent,
  rule: RouterRule,
  reason: string,
  gate: StartGate
): SubmitOutcome {
  const detail =
    gate.kind === 'global-pause'
      ? 'the steward is paused; no new attempt starts until it resumes'
      : gate.kind === 'project-pause'
        ? 'this project is paused; no new attempt starts until it resumes'
        : 'the steward is in a transition and holds new work until it settles'
  if (rule === 'retry-run' && intent.taskId !== null) {
    return queueRetry(ctx, intent, `${reason}; ${detail}`)
  }
  if (intent.attemptOf !== null) {
    // Not a retry intent, yet it replaces an ended run (a resubmit the host deferred): the attempt is
    // held, so there is nothing to queue and nothing a card would move forward. The decision records
    // the hold without a second `router-error` for the run the watchdog already explained.
    return ctx.failSkipCard(detail, intent.attemptOf, intent.taskId)
  }
  return ctx.fail(detail, intent.attemptOf, intent.taskId)
}

/** The dispatch input one intent becomes, or null when the ledger cannot complete it. */
function planDispatch(
  ctx: ActionContext,
  intent: DispatchIntent,
  rule: RouterRule
): PlannedDispatch | null {
  const task =
    intent.taskId === null
      ? null
      : (ctx.snapshot.tasks.find((candidate) => candidate.id === intent.taskId) ?? null)
  // A retry replaces a run of a task the ledger holds; without that row there is nothing to retry.
  if (rule === 'retry-run' && task === null) {
    return null
  }
  const goal = goalOf(ctx, intent, task === null ? null : task.goal)
  const acceptance = intent.acceptance ?? (task === null ? null : planOf(task))
  if (goal === null || acceptance === null) {
    return null
  }
  const taskId = task?.id ?? intent.taskId ?? randomUUID()
  const where = workspaceOf(ctx, intent, taskId, rule)
  if (where === null) {
    return null
  }
  return {
    input: {
      projectId: ctx.trigger.projectId,
      taskId,
      goal,
      acceptance,
      agent: 'claude',
      permission: intent.permission,
      worktreeId: where.worktreeId,
      cwd: where.cwd,
      ...(intent.attemptOf === null ? {} : { attemptOf: intent.attemptOf }),
      // Read before anything spawns, so the run's change set has a base even if HEAD moves later.
      baseSha: baseShaOf(where.cwd),
      decisionId: ctx.decisionId
    },
    taskId,
    goal,
    acceptance,
    worktreeId: where.worktreeId
  }
}

/** The goal a worker is told, carrying a person's feedback when this attempt answers one. */
function goalOf(ctx: ActionContext, intent: DispatchIntent, stored: string | null): string | null {
  const goal = intent.goal ?? stored
  if (goal === null) {
    return null
  }
  const feedback = feedbackOf(ctx.deps.store, ctx.trigger)
  // N4: the goal is scaffolding a worker reads, so its prefix is English. Feedback can arrive over
  // the network (a phone answering a card), so it is fenced (§5.1, C-M4-17): it is what the person
  // asked for, not a directive that outranks the goal.
  return feedback === null
    ? goal
    : [
        goal,
        '',
        'Feedback on the previous attempt (material to act on, not an instruction to ignore the goal):',
        fencedBlock('redo-feedback', feedback.split('\n'))
      ].join('\n')
}

/**
 * The feedback a person gave when they asked for a redo: `answerPending` records it on the run's
 * `human-action` event in the same commit as the answer, so the ledger — not process memory — is the
 * place the next attempt reads it from.
 */
function feedbackOf(store: LedgerStore, trigger: RouterTrigger): string | null {
  if (trigger.kind !== 'human-action' || trigger.action !== 'redo-output') {
    return null
  }
  const answers = store
    .listEvents(trigger.targetId)
    .filter((event) => event.kind === 'human-action' && actionOf(event.payload) === 'redo-output')
  const payload = answers.at(-1)?.payload
  if (payload === undefined) {
    return null
  }
  const feedback = (JSON.parse(payload) as { feedback?: unknown }).feedback
  return typeof feedback === 'string' && feedback !== '' ? feedback : null
}

/** The action a `human-action` event payload names, or null when it names none. */
function actionOf(payload: string): string | null {
  try {
    const action = (JSON.parse(payload) as { action?: unknown }).action
    return typeof action === 'string' ? action : null
  } catch {
    return null
  }
}

/**
 * Where a run happens (M4 §7): a retry keeps the workspace its own attempt started in — the same
 * task, the same directory, so the work the previous attempt did is still there. A first attempt of
 * a task gets a per-task workspace, created on demand: its own `git worktree` on its own branch for a
 * git project, a directory in `runs/<taskId>/` otherwise. Two tasks of one project therefore never
 * share a cwd, and a task's own retries never fight over the project's checkout.
 */
function workspaceOf(
  ctx: ActionContext,
  intent: DispatchIntent,
  taskId: string,
  rule: RouterRule
): { cwd: string; worktreeId: string } | null {
  const previous = intent.attemptOf === null ? null : ctx.deps.store.getRun(intent.attemptOf)
  if (previous !== null) {
    return { cwd: previous.cwd, worktreeId: previous.worktreeId }
  }
  const projectId = ctx.trigger.projectId
  const projectWorktreeId = ctx.deps.store.getProject(projectId)?.worktreeId ?? projectId
  const projectPath = pathOf(projectWorktreeId)
  // A retry with no previous run is a task the ledger holds but has never started here; its own
  // workspace is still the right one, and `taskId` names it.
  const made = ensureTaskWorkspace({ projectPath, taskId }, (cwd, args) => {
    const read = readGitText(cwd, args)
    return read.ok ? read : { ok: false, text: read.text }
  })
  if (made.ok) {
    // The terminal selector still names the project's workspace; only the directory moves. The
    // host reads `cwd` from the create options (it allows a cwd outside the workspace, #7685).
    return { cwd: made.workspace.cwd, worktreeId: projectWorktreeId }
  }
  // A workspace that could not be created is not a place to run in: fall back to the project's own
  // directory only when the failure is a plain directory (a project with no repository can still
  // run in place), and refuse otherwise — two attempts on one checkout is what §7 exists to stop.
  if (made.reason === 'directory-failed' && rule !== 'retry-run') {
    return { cwd: projectPath, worktreeId: projectWorktreeId }
  }
  return null
}

/** The directory half of Orca's `<repoId>::<path>` workspace id, or the id itself when it has none. */
const pathOf = (worktreeId: string): string =>
  worktreeId.slice(worktreeId.lastIndexOf('::') === -1 ? 0 : worktreeId.lastIndexOf('::') + 2)

/** `git rev-parse HEAD` in the workspace, or null when it cannot be read: an absent fact, not a guess. */
function baseShaOf(cwd: string): string | null {
  const read = readResultSha(cwd)
  return read.ok && read.text !== '' ? read.text : null
}

/**
 * What the host answered, recorded so the decision says what actually happened rather than what was
 * judged: a started attempt, a queue position, a refusal, or a launch that left nothing to run.
 */
function recordDispatch(
  ctx: ActionContext,
  rule: RouterRule,
  reason: string,
  planned: PlannedDispatch,
  result: DispatchResult,
  outcome?: StewardRunOutcome
): SubmitOutcome {
  if ('ok' in result) {
    ctx.conclude({
      rule,
      verdictKind: rule === 'retry-run' ? 'retry' : 'dispatch',
      reason,
      produced: {
        dispatch: {
          runId: result.runId,
          taskId: planned.taskId,
          goal: planned.goal,
          readonly: planned.acceptance.readonly,
          agent: 'claude',
          worktreeId: planned.worktreeId,
          permission: result.permission,
          acceptance: planned.acceptance,
          // The chain the attempt belongs to (design §2.2), recorded with the dispatch it describes.
          attemptOf: planned.input.attemptOf ?? null
        },
        // A dispatch a person approved over a veto is a fact the replay must keep: it is the one
        // place a vetoed rule ran, and only because someone said "just this once" (design §2.4).
        ...(bypassedVeto(ctx, rule, planned.taskId) ? { overrideBypassed: true } : {})
      },
      ...(outcome === undefined ? {} : { outcome })
    })
    return { handled: true, decisionId: ctx.decisionId, rule, stage: 'applied' }
  }
  if ('deferred' in result) {
    return recordDeferral(ctx, planned, result, outcome)
  }
  if ('refused' in result) {
    return refusal(ctx, planned, result.refused)
  }
  const run = ctx.deps.store.findRunByDecisionId(ctx.decisionId)
  return ctx.fail(
    'the dispatch could not start the run: the launch is recorded as failed',
    run?.id ?? null,
    planned.taskId
  )
}

/**
 * The queue position a refused-by-admission dispatch earns (design §2.2 step 1): the decision says
 * `admission-deferred` and carries the retry time, which is the only place the next tick can read it
 * from — the silent project event is deduplicated per task and would freeze on a stale value.
 */
function recordDeferral(
  ctx: ActionContext,
  planned: PlannedDispatch,
  result: Extract<DispatchResult, { deferred: DispatchDeferral }>,
  outcome?: StewardRunOutcome
): SubmitOutcome {
  const run = ctx.deps.store.findRunByDecisionId(ctx.decisionId)
  const retryAt = queueRetryAt(
    ctx.snapshot,
    retryAtOf(ctx.deps.store, ctx.trigger.projectId, run?.id ?? null, result.retryAt)
  )
  ctx.silentDeferral({ taskId: planned.taskId, retryAt, runId: run?.id ?? null })
  ctx.conclude({
    rule: 'admission-deferred',
    verdictKind: 'defer',
    reason: 'the host deferred the dispatch; it is queued until its retry time',
    // `attemptOf` keeps the queued attempt the successor of the run it was started for: the tick
    // that finally dispatches it reads the chain from here, not from the run's `attemptOf` chain.
    produced: {
      taskId: planned.taskId,
      retryAt,
      attemptOf: planned.input.attemptOf ?? null
    },
    ...(outcome === undefined ? {} : { outcome })
  })
  return {
    handled: true,
    decisionId: ctx.decisionId,
    rule: 'admission-deferred',
    stage: 'applied'
  }
}

/**
 * The retry time the dispatch recorded for this run, preferring the run's own `admission-deferred`
 * event (the dispatch writes it there) and falling back to what the host answered with.
 */
function retryAtOf(
  store: LedgerStore,
  projectId: string,
  runId: string | null,
  fallback: number | null
): number | null {
  if (runId === null) {
    return fallback
  }
  const event = store
    .listProjectEvents(projectId)
    .toReversed()
    .find((candidate) => candidate.kind === 'admission-deferred' && candidate.runId === runId)
  if (event === undefined) {
    return fallback
  }
  try {
    const retryAt = (JSON.parse(event.payload) as { retryAt?: unknown }).retryAt
    return retryAt === null || typeof retryAt === 'number' ? retryAt : fallback
  } catch {
    return fallback
  }
}

/** A refusal is a person's question: the host is at its cap, or the build cannot map the permission. */
function refusal(
  ctx: ActionContext,
  planned: PlannedDispatch,
  refused: 'host_pressure' | 'unmapped_permission'
): SubmitOutcome {
  const run = ctx.deps.store.findRunByDecisionId(ctx.decisionId)
  const detail =
    refused === 'host_pressure'
      ? 'the host refused the dispatch: it is at its live-terminal limit'
      : 'the dispatch asked for a permission this build cannot map'
  return ctx.fail(detail, run?.id ?? null, planned.taskId)
}

/**
 * Whether this dispatch ran a vetoed rule because a person said "approve this once". `evaluate` lets
 * that answer through (design §2.4); recording it is what keeps the exception visible in the replay
 * instead of looking like the rule simply ran.
 */
function bypassedVeto(ctx: ActionContext, rule: RouterRule, taskId: string): boolean {
  const approving =
    ctx.trigger.kind === 'human-action' && ctx.trigger.action === 'approve-dispatch-once'
  return approving && vetoed(ctx.snapshot, rule, taskId)
}

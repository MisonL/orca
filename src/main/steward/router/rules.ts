import type {
  AcceptanceConclusion,
  RouterRule,
  RouterTrigger,
  WorkerReport
} from '../../../shared/steward-m3-types'
import { LOOK_AROUND_SOURCE } from '../../../shared/steward-m3-types'
import type { RunState, StewardRun, StewardTask } from '../ledger/types'
import type { RunEvidence } from './evidence'

/**
 * The router's vocabulary (design §5): the constants the runner and the stall scan share, the
 * snapshot one judgement reads, the payloads a verdict carries, and the predicates every rule is
 * built from. Pure data and pure functions — the table itself and `evaluate` live in `evaluate.ts`.
 */

/** One more attempt is allowed while `attemptCount <= MAX_ATTEMPTS`: a first attempt already counts. */
export const MAX_ATTEMPTS = 1
/** A silent admission deferral older than this escalates to a person (design §2.2, step 1). */
export const DEFERRED_ESCALATE_MINUTES = 30
/**
 * How long a queue position waits before the router tries it again, when the host names no time
 * (an admission cap has none). Without a time of its own a queue entry is *immediately* due — every
 * tick would re-dispatch it, be deferred again and book another attempt — so the router supplies one.
 */
export const DEFERRED_RETRY_MINUTES = 5
/** Runs started today in one project; at or above this the project stops dispatching. */
export const PROJECT_RUN_CAP = 20
/** Runs started today across every project; at or above this nothing dispatches. */
export const GLOBAL_RUN_CAP = 200

/** Everything one judgement reads, read whole and never by a "recent" window (design §5). */
export type RouterSnapshot = {
  /** The judgement's clock; `evaluate` never reads a real one. */
  now: number
  openRuns: StewardRun[]
  /** The run this trigger points at; may be terminal; null when the trigger names none. */
  targetRun: StewardRun | null
  tasks: StewardTask[]
  report: WorkerReport | null
  evidence: RunEvidence | null
  acceptance: AcceptanceConclusion | null
  /** From `countRunsSince(midnight today)` — the ledger, not a memory counter. */
  budget: { projectRunsToday: number; globalRunsToday: number }
  /**
   * Today already holds a `budget-stop` card, read from the same bounded decision window as the
   * queue. The budget is asked on every tick, so without this the spent day would write an 8 KB
   * `budget-stop` conclusion a minute and push every narrative decision out of the view's window;
   * with it the day's first card is the one record, and the next day opens a new one. Only ticks are
   * silenced: a message or an approval still records that the budget stopped it (no new card).
   */
  budgetStopOpen: boolean
  overrides: { rule: RouterRule; taskId: string | null }[]
  projectPermission: 'standard' | 'restricted' | 'full'
  /** Dispatches queued by `admission-deferred`, from the latest such decision per task. */
  deferred: DeferredDispatch[]
  /**
   * M4's pause switches, read when the snapshot is built so the judgement stays pure (design §8.2,
   * C-M4-23). `globalPaused` is the ledger's global pause for today; `projectPaused` is this
   * project's. Both only stop *new* attempts — a retry is gated where the attempt is created, not
   * here, because `retry-run`'s `applies` answers a different question.
   */
  paused: { global: boolean; project: boolean; globalUntil: number | null }
  /**
   * Whether a watchdog, not the agent, ended the target run (C-M4-22). A killed run follows M3's
   * failure path like any other failure — it is only *how* it ended that differs, and the outcome
   * record must not call a kill an operator close.
   */
  watchdogEnded: boolean
  /**
   * Whether work for this external object is already in flight (design §5.1, C-M4-15): read from the
   * origin claims the ledger holds, so two router instances judging the same object agree.
   * `null` means the trigger names no external object.
   */
  originInFlight: boolean | null
}

/** The external trigger's shape, as the rule needs to see it (design §5.1). */
export type ExternalTriggerFacts = {
  kind: 'external'
  source: 'github' | 'im' | 'schedule' | typeof LOOK_AROUND_SOURCE
  summary: string
  originKey: string
}

/** Whether this trigger is M5's look (design §4.1): the fourth external source, judged by v3. */
export function isLookAroundTrigger(trigger: RouterTrigger): boolean {
  return trigger.kind === 'external' && trigger.source === LOOK_AROUND_SOURCE
}

export type DeferredDispatch = {
  taskId: string
  retryAt: number | null
  since: number
  /** The run this queued attempt replaces, when the decision that queued it named one (§2.2). */
  attemptOf?: string | null
}

/** The plan the router session drafted for a message; null when drafting failed. */
export type DraftPlan = {
  goal: string
  acceptance: { criteria: string[]; readonly: boolean }
  agent: 'claude'
  /**
   * The task a card's plan belongs to. A planned message has none (the dispatch allocates it); a
   * card about a queued dispatch carries it so an approval dispatches the same task, not a new one.
   */
  taskId?: string | null
  /** The run an approved dispatch replaces, carried on a card raised about a queued retry (§2.2). */
  attemptOf?: string | null
}

/**
 * What a dispatch (a first attempt or a retry) must be told. A null field means "read it from the
 * ledger row": the runner allocates task ids and knows which row a retry replaces, while this file
 * only judges. `permission` is the mode asked for; `full` never reaches a dispatch.
 */
export type DispatchIntent = {
  taskId: string | null
  goal: string | null
  acceptance: { criteria: string[]; readonly: boolean } | null
  agent: 'claude'
  permission: 'standard' | 'restricted'
  /** The rejected run this attempt replaces; null for a task's first attempt. */
  attemptOf: string | null
}

/** The ended run whose report is being settled; the judge (Task 7) decides accept or reject. */
export type SettlementIntent = { runId: string; taskId: string }

/** Which of the three escalation cards a person is being asked about (design §2.4). */
export type EscalationCard = 'decision-pending' | 'router-error' | 'interrupted'

export type EscalationIntent = {
  card: EscalationCard
  taskId: string | null
  runId: string | null
  /** Why this went to a person, in one sentence; the card shows it. */
  detail: string
  /**
   * The queued dispatch this hand-off takes out of the queue: the card now owns the work, so the
   * router stops retrying it. Only an escalation that came from a queue entry sets it — a card about
   * a run must not clear an unrelated task's queue position.
   */
  consumesQueue?: string | null
}

export type BudgetIntent = {
  projectRunsToday: number
  globalRunsToday: number
  /** Which cap was reached; both are hard stops. */
  reached: 'project' | 'global'
}

export type DeferralIntent = { deferred: { taskId: string; retryAt: number | null }[] }

/** One judgement: the rule that fired, the verdict it concluded, and exactly what to act on. */
export type RouterVerdict =
  | { rule: 'dispatch-task'; kind: 'dispatch'; reason: string; dispatch: DispatchIntent }
  | {
      rule: 'external-task'
      kind: 'dispatch'
      reason: string
      dispatch: DispatchIntent
      /** Where the work came from, so the task and its PR can link back to the event (C-M4-15). */
      origin: { source: string; externalId: string }
    }
  | { rule: 'retry-run'; kind: 'retry'; reason: string; retry: DispatchIntent }
  | { rule: 'accept-report'; kind: 'accept'; reason: string; settlement: SettlementIntent }
  | { rule: 'escalate-ambiguous'; kind: 'escalate'; reason: string; escalation: EscalationIntent }
  | { rule: 'budget-stop'; kind: 'budget'; reason: string; budget: BudgetIntent }
  | { rule: 'admission-deferred'; kind: 'defer'; reason: string; deferral: DeferralIntent }
  | { rule: 'wait'; kind: 'wait'; reason: string }

/** What an entry's `applies` and `decide` are handed. */
export type RuleContext = {
  snapshot: RouterSnapshot
  trigger: RouterTrigger
  draft: DraftPlan | null
}

export type RouterRuleEntry = {
  rule: RouterRule
  /** Whether this rule is the one that fires; the first true entry in the table wins. */
  applies: (context: RuleContext) => boolean
  /** The verdict for a rule whose `applies` answered true. */
  decide: (context: RuleContext) => RouterVerdict
}

const ENDED_RUN_STATES: ReadonlySet<RunState> = new Set<RunState>(['finished', 'failed'])

/**
 * Whether the run's process has ended, whatever it left behind. A plain predicate, not a type guard:
 * every run the router holds is already a `StewardRunSummary`, so narrowing to `StewardRun` narrows
 * the false branch to `never` and a caller cannot name the run in its own refusal.
 */
export function hasEnded(run: { state: RunState } | null): boolean {
  return run !== null && ENDED_RUN_STATES.has(run.state)
}

/**
 * The exit causes that prove the agent itself stopped; the rest leave the run in flight (§2.3).
 * `watchdog-terminated` is the ledger's own report of who ended the run (C-M4-22): the kill proves
 * the process is gone, and the run it settled is `failed`, which is the retry that follows.
 */
export function provesTheExit(cause: string | null): boolean {
  return cause === 'exited' || cause === 'operator_close' || cause === 'watchdog-terminated'
}

/** The task the target run belongs to, when the snapshot holds both. */
export function taskOf(snapshot: RouterSnapshot): StewardTask | null {
  const taskId = snapshot.targetRun?.taskId
  return taskId === undefined ? null : (snapshot.tasks.find((task) => task.id === taskId) ?? null)
}

/** A task we cannot see cannot be judged: an unknown attempt count is not "spent". */
export function attemptsRemain(task: StewardTask | null): boolean {
  return task === null || task.attemptCount <= MAX_ATTEMPTS
}

/** Which run budget, if either, is spent; a project cap is reported before the global one. */
export function budgetReached(snapshot: RouterSnapshot): 'project' | 'global' | null {
  if (snapshot.budget.projectRunsToday >= PROJECT_RUN_CAP) {
    return 'project'
  }
  return snapshot.budget.globalRunsToday >= GLOBAL_RUN_CAP ? 'global' : null
}

/** `full` never auto-dispatches, so the only modes that reach a dispatch are these two. */
export function dispatchPermission(snapshot: RouterSnapshot): 'standard' | 'restricted' {
  return snapshot.projectPermission === 'restricted' ? 'restricted' : 'standard'
}

/** The report to settle: the snapshot's copy, falling back to the one the evidence read. */
export function reportOf(snapshot: RouterSnapshot): WorkerReport | null {
  return snapshot.report ?? snapshot.evidence?.report ?? null
}

/**
 * The retry time a queue position carries: the one the host named, or — when it named none, as an
 * admission cap never does — the router's own backoff. A position left with `retryAt: null` is due
 * immediately (`canStartNow`), so leaving it null would re-dispatch the same task on every tick and
 * book an attempt each time.
 */
export function queueRetryAt(snapshot: Pick<RouterSnapshot, 'now'>, named: number | null): number {
  return named ?? snapshot.now + DEFERRED_RETRY_MINUTES * 60_000
}

/** Deferred entries still waiting for a retry time that has not arrived yet. */
export function waitingDeferred(snapshot: RouterSnapshot): DeferredDispatch[] {
  return snapshot.deferred.filter((entry) => entry.retryAt !== null && entry.retryAt > snapshot.now)
}

/**
 * Whether this tick can start the queued dispatch: its retry time has arrived and the task row still
 * carries a readable plan. Only `dispatchableDeferred` asks it — `deferredEscalation` sorts the
 * entries by how long they have waited instead.
 */
function canStartNow(snapshot: RouterSnapshot, entry: DeferredDispatch): boolean {
  if (entry.retryAt !== null && entry.retryAt > snapshot.now) {
    return false
  }
  return planOfTask(snapshot, entry.taskId) !== null
}

/** The stored plan of the task a queue entry names, or null when the row or its plan is gone. */
function planOfTask(
  snapshot: RouterSnapshot,
  taskId: string
): { criteria: string[]; readonly: boolean } | null {
  const task = snapshot.tasks.find((candidate) => candidate.id === taskId)
  return task === undefined ? null : planOf(task)
}

/**
 * The first queued dispatch that has outlived its escalation window (design §2.2): the wait is
 * measured from when it began, so a dispatch that keeps being deferred counts as waiting just as one
 * whose retry time has not arrived. Leaving due entries to `dispatch-task` unconditionally would let
 * a host that defers on every tick start (and fail) one run per tick forever, and no card would ever
 * tell a person.
 */
export function overdueDeferred(snapshot: RouterSnapshot): DeferredDispatch | null {
  return (
    snapshot.deferred.find(
      (entry) => snapshot.now - entry.since > DEFERRED_ESCALATE_MINUTES * 60_000
    ) ?? null
  )
}

/** The stored acceptance a queued task was dispatched with, or null when it cannot be read. */
export function planOf(task: StewardTask): { criteria: string[]; readonly: boolean } | null {
  if (task.acceptanceJson === null || task.acceptanceJson === '') {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(task.acceptanceJson)
    if (typeof parsed !== 'object' || parsed === null) {
      return null
    }
    const { criteria, readonly } = parsed as Record<string, unknown>
    if (
      !Array.isArray(criteria) ||
      !criteria.every((criterion) => typeof criterion === 'string') ||
      typeof readonly !== 'boolean'
    ) {
      return null
    }
    return { criteria, readonly }
  } catch {
    return null
  }
}

/** The next deferred dispatch the router can actually start: due, with a readable plan. */
export function dispatchableDeferred(snapshot: RouterSnapshot): DeferredDispatch | null {
  return snapshot.deferred.find((entry) => canStartNow(snapshot, entry)) ?? null
}

/**
 * The card a queued dispatch earns once it has outlived its escalation window (design §2.2). What
 * separates the two kinds is whether there is still something to dispatch: a plan a person can
 * approve as it stands is a decision, and a queue entry whose task row or plan is gone is the
 * router's own error, because no answer could start anything.
 */
export function deferredEscalation(snapshot: RouterSnapshot): EscalationIntent | null {
  const overdue = overdueDeferred(snapshot)
  if (overdue === null) {
    return null
  }
  return planOfTask(snapshot, overdue.taskId) !== null
    ? {
        card: 'decision-pending',
        taskId: overdue.taskId,
        runId: null,
        detail: 'a queued dispatch has waited past its escalation window',
        consumesQueue: overdue.taskId
      }
    : {
        card: 'router-error',
        taskId: overdue.taskId,
        runId: null,
        detail: 'a queued dispatch cannot start: its task row or its plan is gone',
        consumesQueue: overdue.taskId
      }
}

/**
 * Whether a rule is vetoed in a scope: project-wide (`taskId: null`) or for exactly this task. One
 * predicate for the downgrade that stops a vetoed rule running and for the approval that spends a
 * person's "just this once", so the two cannot disagree about what counts as vetoed.
 */
export function vetoed(snapshot: RouterSnapshot, rule: RouterRule, taskId: string | null): boolean {
  return snapshot.overrides.some(
    (override) => override.rule === rule && (override.taskId === null || override.taskId === taskId)
  )
}

/**
 * The trigger is one where the router would normally start work, so the budget gate applies.
 *
 * `external` is here because §5.1 puts `external-task` **after** `budget-stop`: an event that arrives
 * on a spent day must reach the budget rule and be told so, not fall through to `wait` and leave no
 * trace at all.
 */
export function startsWork(trigger: RouterTrigger): boolean {
  if (trigger.kind === 'message' || trigger.kind === 'tick' || trigger.kind === 'external') {
    return true
  }
  return (
    trigger.kind === 'human-action' &&
    (trigger.action === 'approve-dispatch-once' ||
      trigger.action === 'retry-once' ||
      trigger.action === 'redo-output')
  )
}

/**
 * Whether a run-ended trigger asks for another attempt. One predicate for both halves: the retry
 * rule that would start it, and the budget gate that has to report it when the budget says no.
 *
 * A retry needs something to retry: the run's task must be readable and carry a plan, or the new
 * attempt would be dispatched with nothing to judge it against. A full-access project never retries
 * automatically — the same rule that bars its first dispatch (design §2.2) — so its report-less run
 * goes to a person instead.
 */
export function retryWanted(snapshot: RouterSnapshot, trigger: RouterTrigger): boolean {
  const task = taskOf(snapshot)
  return (
    trigger.kind === 'run-ended' &&
    // The ledger's own record of a watchdog kill proves the ending even when the host could not
    // label the exit (the local-PTY fallback reports `unknown`, measured 2026-12-14).
    (provesTheExit(trigger.cause) || snapshot.watchdogEnded) &&
    snapshot.projectPermission !== 'full' &&
    hasEnded(snapshot.targetRun) &&
    reportOf(snapshot) === null &&
    task !== null &&
    // M5 §4.6: a look has no retry path. Its rejections settle failed (runner-settlement), and no
    // rule-layer retry may revive one — the next look is tomorrow's slot, not this run again.
    task.source !== LOOK_AROUND_SOURCE &&
    planOf(task) !== null &&
    attemptsRemain(task)
  )
}

/** The run a retry replaces: the ended run, or the one a person named. */
export function retryAttemptOf(trigger: RouterTrigger): string | null {
  if (trigger.kind === 'run-ended') {
    return trigger.runId
  }
  return trigger.kind === 'human-action' ? trigger.targetId : null
}

/** The count a budget verdict quotes as spent, and the cap it met. */
export function budgetTally(
  snapshot: RouterSnapshot,
  reached: 'project' | 'global'
): { spent: number; cap: number } {
  return reached === 'project'
    ? { spent: snapshot.budget.projectRunsToday, cap: PROJECT_RUN_CAP }
    : { spent: snapshot.budget.globalRunsToday, cap: GLOBAL_RUN_CAP }
}

/** The task a verdict acts on, read from its own payload; null means the whole project. */
export function scopeTaskIdOf(verdict: RouterVerdict): string | null {
  switch (verdict.kind) {
    case 'dispatch':
      return verdict.dispatch.taskId
    case 'retry':
      return verdict.retry.taskId
    case 'accept':
      return verdict.settlement.taskId
    case 'escalate':
    case 'budget':
    case 'defer':
    case 'wait':
      return null
  }
}

/** What a first attempt is told: the drafted plan for a message, the stored plan for a queue. */
export function dispatchIntent({ snapshot, trigger, draft }: RuleContext): DispatchIntent {
  if (trigger.kind === 'tick') {
    const queued = dispatchableDeferred(snapshot)
    const task =
      queued === null
        ? null
        : (snapshot.tasks.find((candidate) => candidate.id === queued.taskId) ?? null)
    return {
      taskId: task?.id ?? queued?.taskId ?? null,
      goal: task?.goal ?? null,
      acceptance: task === null ? null : planOf(task),
      agent: 'claude',
      permission: dispatchPermission(snapshot),
      // A queued replacement is still the successor of the run it replaces (design §2.2).
      attemptOf: queued?.attemptOf ?? null
    }
  }
  return {
    taskId: draft?.taskId ?? null,
    goal: draft?.goal ?? null,
    acceptance: draft?.acceptance ?? null,
    agent: 'claude',
    permission: dispatchPermission(snapshot),
    attemptOf: draft?.attemptOf ?? null
  }
}

/**
 * The judgement input, serialized the one way its digest can be recomputed: object keys sorted at
 * every depth, arrays in order. `snapshotJson` in the ledger is this exact string (design §5), so
 * two snapshots carrying the same facts digest the same however they were built.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalValue)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  const record = value as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, canonicalValue(record[key])])
  )
}

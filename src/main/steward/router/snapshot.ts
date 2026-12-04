import type { RouterTrigger, StewardDecision, WorkerReport } from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { watchdogOf } from '../watchdog/watchdog-facts'
import { collectEvidence, type RunEvidence } from './evidence'
import type { DeferredDispatch, RouterSnapshot } from './rules'

/**
 * The one snapshot builder (design §5): everything a judgement reads, read whole and never through a
 * "recent" window, so the same ledger always yields the same input. `evaluate` stays pure; this file
 * is where the facts come from, and every field here is one the rule table actually consults.
 *
 * Two details are load-bearing rather than incidental:
 * - the run a trigger names is read even when it has already ended (the rules settle ended runs), and
 * - a queued dispatch is derived from the decisions the runner wrote, never from the silent project
 *   event: that event is deduplicated per task, so it would freeze on the first (stale) retry time.
 */

/** The actions whose judgement needs the run they name, so its task can scope a veto. */
const RUN_SCOPED_HUMAN_ACTIONS: ReadonlySet<string> = new Set(['retry-once', 'redo-output'])

/**
 * How many of a project's newest decisions the queue reader looks through. The snapshot is normally
 * read whole; this is the one field that cannot be, because the decision table grows for the life of
 * the ledger. A queue position whose `since` only accumulates over the newest 500 decisions is
 * treated as gone once it falls out of the window — an honest bound, not a silent read of the table.
 */
export const DECISION_SNAPSHOT_SCAN_LIMIT = 500

/**
 * Everything one judgement reads (Task 6's `RouterSnapshot`), built from the ledger. `now` is the
 * caller's clock — a tick passes its own — so the budget day and the deferral window are decided by
 * the same instant the judgement will use.
 */
export async function buildSnapshot(
  store: LedgerStore,
  trigger: RouterTrigger,
  now: number
): Promise<RouterSnapshot> {
  const targetRun = targetRunOf(store, trigger)
  // The evidence read may record a new `report` event, so it runs before the report is read.
  const evidence = targetRun === null ? null : await evidenceOf(store, targetRun)
  const midnight = startOfDay(now)
  // One bounded read serves both fields that look back through the decision table: the queue's
  // `since`, and whether today's budget card is already recorded.
  const recent = store.listDecisions({
    projectId: trigger.projectId,
    limit: DECISION_SNAPSHOT_SCAN_LIMIT
  })
  return {
    now,
    openRuns: store.listOpenRuns(),
    targetRun,
    tasks: store.listTasks(),
    report: targetRun === null ? null : reportOf(store, targetRun.id, evidence),
    evidence,
    // No rule reads an independent acceptance: the session that concludes one is called by the
    // settle action itself (Task 8), after the judgement has already been made.
    acceptance: null,
    budget: {
      projectRunsToday: store.countRunsSince(midnight, trigger.projectId),
      globalRunsToday: store.countRunsSince(midnight)
    },
    overrides: store.listOverrides(trigger.projectId).map(({ rule, taskId }) => ({ rule, taskId })),
    // A project the ledger does not hold is judged at the strictest level: nothing is dispatched
    // automatically on a permission nobody recorded.
    projectPermission: store.getProject(trigger.projectId)?.permissionLevel ?? 'restricted',
    // The queue's `since` only accumulates over the newest DECISION_SNAPSHOT_SCAN_LIMIT decisions: a
    // queue position older than that window is treated as gone. Reading the whole table here made
    // every tick scan every decision the ledger ever wrote.
    deferred: deferredOf(recent),
    budgetStopOpen: budgetStopOpenOf(recent, midnight),
    // M4's pause switches (design §8.2, C-M4-23). Read here, judged in `evaluate`: the only place a
    // new attempt can be stopped is where it is created, which is why these are *also* checked at
    // `startAttempt` — a retry never consults `external-task`/`dispatch-task`.
    paused: {
      global: store.isGloballyPaused(midnight),
      project: store.isProjectAutoPaused(trigger.projectId, now),
      // The global pause's own deadline, so a retry held by it keeps a queue position that becomes due
      // when the pause ends rather than the router's generic backoff (C-M4-23).
      globalUntil: store.globalPauseUntil()
    },
    // Read from the run's own record: the exit of a killed process looks like the agent's own end.
    watchdogEnded: targetRun !== null && watchdogOf(store, targetRun.id) !== null,
    // An external object already being worked on merges instead of dispatching (design §5.1).
    originInFlight:
      trigger.kind === 'external'
        ? store.hasOriginClaim(trigger.projectId, trigger.originKey)
        : null
  }
}

/** The run the trigger points at, terminal or not; a message and a tick point at none. */
function targetRunOf(store: LedgerStore, trigger: RouterTrigger): StewardRunSummary | null {
  if (trigger.kind === 'run-ended') {
    return store.getRun(trigger.runId)
  }
  if (trigger.kind === 'human-action' && RUN_SCOPED_HUMAN_ACTIONS.has(trigger.action)) {
    return store.getRun(trigger.targetId)
  }
  return null
}

/**
 * The run's evidence, or null when it cannot be read at all. Null is a fact the rules escalate on
 * ("the run left a report but its evidence could not be read"), never a silent pass.
 */
async function evidenceOf(store: LedgerStore, run: StewardRunSummary): Promise<RunEvidence | null> {
  try {
    return await collectEvidence(store, run)
  } catch {
    // A ledger or a working directory that cannot answer is reported as unreadable evidence.
    return null
  }
}

/** The report the run's last `report` event carries, falling back to the one the evidence read. */
function reportOf(
  store: LedgerStore,
  runId: string,
  evidence: RunEvidence | null
): WorkerReport | null {
  const reports = store.listEvents(runId).filter((event) => event.kind === 'report')
  const payload = reports.at(-1)?.payload
  if (payload !== undefined) {
    const parsed = parseReport(payload)
    if (parsed !== null) {
      return parsed
    }
  }
  return evidence?.report ?? null
}

/** A stored `report` event payload as the judge reads it; anything else is no report. */
function parseReport(payload: string): WorkerReport | null {
  try {
    const parsed: unknown = JSON.parse(payload)
    if (typeof parsed !== 'object' || parsed === null) {
      return null
    }
    const { summary, commands, risks } = parsed as Record<string, unknown>
    if (typeof summary !== 'string' || typeof risks !== 'string' || !Array.isArray(commands)) {
      return null
    }
    return { summary, commands: commands as WorkerReport['commands'], risks }
  } catch {
    return null
  }
}

/**
 * The dispatches still queued, newest conclusion per task. A later decision about the same task
 * means the queue entry was consumed — it was dispatched, retried or vetoed — so it is dropped
 * instead of being offered to the next tick for ever.
 */
function deferredOf(decisions: readonly StewardDecision[]): DeferredDispatch[] {
  const queued = new Map<string, DeferredDispatch>()
  for (const decision of decisions) {
    const deferral = deferralOf(decision)
    if (deferral !== null) {
      // The escalation window is cumulative over one contiguous wait (design §2.2): a re-deferral
      // refreshes the retry time, never the moment the wait began. Refreshing `since` too would
      // keep a queue entry that is deferred on every tick forever young, and the card a person is
      // owed after 30 minutes would never be written.
      const since = queued.get(deferral.taskId)?.since ?? decision.at
      queued.set(deferral.taskId, { ...deferral, since })
      continue
    }
    const taskId = consumedTaskIdOf(decision)
    if (taskId !== null) {
      queued.delete(taskId)
    }
  }
  return [...queued.values()]
}

/**
 * The queue position a decision records, read from its produced shape rather than its rule: a
 * settlement that could not start its replacement records the queue inside the settlement's own
 * conclusion (`rule: 'accept-report'`), and the rule column must keep saying what was judged.
 */
function deferralOf(decision: StewardDecision): Omit<DeferredDispatch, 'since'> | null {
  const produced: unknown = decision.produced
  if (typeof produced !== 'object' || produced === null) {
    return null
  }
  const { taskId, retryAt, attemptOf } = produced as Record<string, unknown>
  if (typeof taskId !== 'string') {
    return null
  }
  if (retryAt !== null && typeof retryAt !== 'number') {
    return null
  }
  return {
    taskId,
    retryAt,
    ...(typeof attemptOf === 'string' || attemptOf === null ? { attemptOf } : {})
  }
}

/**
 * The task a decision took out of the queue: only the two records that name one explicitly count —
 * a dispatch that started a run, and a hand-off that says it consumed the queue position. A decision
 * merely *about* the task (a wait, a budget report, an escalation about a run) leaves the queue alone.
 */
function consumedTaskIdOf(decision: StewardDecision): string | null {
  return decision.produced?.dispatch?.taskId ?? decision.produced?.consumedQueue ?? null
}

/**
 * Whether today's budget card is already recorded: an applied `budget-stop` decision with a card
 * behind it, written since local midnight. A conclusion written before the card is not counted — a
 * crash between the two leaves the day open, and the next trigger writes the card it is owed.
 *
 * Known boundary: `at` is stamped when the conclusion lands (`Date.now()`) while the card's day comes
 * from `snapshot.now`. A judgement at 23:59:59.9 that lands at 00:00:00.1 counts as "today" on the new
 * day too, so the day's card is not opened by that judgement — and, when the new day has no card yet,
 * only a message or an approval of a pending card reaches this rule and writes it. A `retry-once` /
 * `redo-output` / retry-wanting `run-ended` never gets here: `retry-run` sits above `budget-stop` and
 * settles those itself. Nothing starts while the budget is spent either way. The window is
 * milliseconds and the day's budget must already be spent before midnight; accepted rather than
 * widening this read.
 */
function budgetStopOpenOf(decisions: readonly StewardDecision[], midnight: number): boolean {
  return decisions.some(
    (decision) =>
      decision.rule === 'budget-stop' &&
      decision.at >= midnight &&
      decision.produced?.escalation !== undefined
  )
}

/** Local midnight: the budget is "runs started today" in the operator's own day. */
function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

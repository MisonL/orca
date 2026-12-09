import type { RouterRule, StewardRunOutcome } from '../../../shared/steward-m3-types'
import type { DispatchAcceptance, DispatchTaskInput } from '../dispatch/dispatch-plan'
import type { DispatchDeferral, DispatchResult } from '../dispatch/dispatch-task'
import type { LedgerStore } from '../ledger/store'
import { queueRetryAt, vetoed } from './rules'
import type { ActionContext, SubmitOutcome } from './runner-context'
import { refusal } from './runner-refusals'

/**
 * Recording what the host answered (design §2.2): the planning half lives in `runner-dispatch.ts`
 * and hands its result here. One dispatch, resolved against the ledger: what the record will quote
 * and what the host is told.
 */
export type PlannedDispatch = {
  input: DispatchTaskInput
  taskId: string
  goal: string
  acceptance: DispatchAcceptance
  worktreeId: string
  /** The external object this attempt claims, or null when the attempt has none (§5.1). */
  originKey: string | null
}

/**
 * What the host answered, recorded so the decision says what actually happened rather than what was
 * judged: a started attempt, a queue position, a refusal, or a launch that left nothing to run.
 */
export function recordDispatch(
  ctx: ActionContext,
  rule: RouterRule,
  reason: string,
  planned: PlannedDispatch,
  result: DispatchResult,
  outcome?: StewardRunOutcome,
  origin?: { source: string; externalId: string }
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
        // Where the work came from (C-M4-15): the task card and its PR link back to the event.
        ...(origin === undefined ? {} : { origin }),
        // A dispatch a person approved over a veto is a fact the replay must keep: it is the one
        // place a vetoed rule ran, and only because someone said "just this once" (design §2.4).
        ...(bypassedVeto(ctx, rule, planned.taskId) ? { overrideBypassed: true } : {})
      },
      ...(outcome === undefined ? {} : { outcome })
    })
    return { handled: true, decisionId: ctx.decisionId, rule, stage: 'applied' }
  }
  if ('merged' in result) {
    return recordMerged(ctx, rule, reason, planned, result.originKey, outcome)
  }
  if ('deferred' in result) {
    return recordDeferral(ctx, planned, result, outcome)
  }
  if ('refused' in result) {
    return refusal(ctx, planned.taskId, result)
  }
  const run = ctx.deps.store.findRunByDecisionId(ctx.decisionId)
  return ctx.fail(
    'the dispatch could not start the run: the launch is recorded as failed',
    run?.id ?? null,
    planned.taskId
  )
}

/**
 * The event merged into the task that already works the object (§5.1): the trigger row records it as
 * `merged`, and the decision says so with the task it joined. Nothing is dispatched, and no card is
 * owed — the person sees one task, which is the whole point of the claim.
 *
 * The recorded kind is `wait`, not the `dispatch` the rule asked for: the action reached a different
 * fact, and `rewriteMarker` records the rule's own answer beside it (`--verify` compares against
 * that, M4 C-M4-24).
 */
function recordMerged(
  ctx: ActionContext,
  rule: RouterRule,
  reason: string,
  planned: PlannedDispatch,
  originKey: string,
  outcome?: StewardRunOutcome
): SubmitOutcome {
  // A retry that lost the claim is not a merge: the task this attempt replaces is not the one working
  // the object any more, and design §5.1 (NSF-4) refuses the retry outright rather than letting two
  // work lines revise one task. The card names the condition; nothing is queued or forced. The
  // rejection the retry carried is still recorded — the report did not count whatever the object is
  // doing — so the old run keeps the conclusion it earned.
  if (rule === 'retry-run') {
    const detail = `the object ${originKey} now has another task working on it; this retry is refused until that task ends or is stopped`
    const card = ctx.card({
      kind: 'router-error',
      taskId: planned.taskId,
      runId: planned.input.attemptOf ?? null,
      detail
    })
    ctx.conclude({
      rule,
      verdictKind: 'escalate',
      reason: detail,
      // A look's claim writes no card (M5 §4.8); the refusal is still the conclusion.
      produced: card === null ? {} : { escalation: { projectEventId: card, kind: 'router-error' } },
      ...(outcome === undefined ? {} : { outcome })
    })
    return { handled: true, decisionId: ctx.decisionId, rule, stage: 'applied' }
  }
  return concludeMerged(
    ctx,
    rule,
    `${reason}; the object is already being worked on`,
    originKey,
    outcome
  )
}

/**
 * The conclusion a merged event leaves, shared by the two entrances — the claim lost inside the
 * dispatch transaction, and the snapshot that already saw the claim. One wording and one shape, so
 * "this event merged" reads the same however the loop learned it.
 */
export function concludeMerged(
  ctx: ActionContext,
  rule: RouterRule,
  reason: string,
  originKey: string,
  outcome?: StewardRunOutcome
): SubmitOutcome {
  if (ctx.trigger.kind === 'external') {
    ctx.deps.store.markTriggerMerged(ctx.trigger.rawRef.externalId)
  }
  // The task the event joined, read back from the claim: the decision says which task it merged
  // into, not merely that it merged somewhere.
  const holder = ctx.deps.store.originClaimHolder(ctx.trigger.projectId, originKey)
  ctx.conclude({
    rule,
    verdictKind: 'wait',
    reason,
    produced: {
      merged: { originKey, taskId: holder },
      origin: {
        // The trigger names the object; the key's first segment is the source (`gh`, `im`, `sched`).
        source:
          ctx.trigger.kind === 'external' ? ctx.trigger.source : (originKey.split(':')[0] ?? ''),
        externalId: originKey
      }
    },
    ...(outcome === undefined ? {} : { outcome })
  })
  return { handled: true, decisionId: ctx.decisionId, rule, stage: 'applied' }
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

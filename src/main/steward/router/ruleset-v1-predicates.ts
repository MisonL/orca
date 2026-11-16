/**
 * RULESET v1's retry and budget predicates, frozen because v1's `retry-run` and `budget-stop` rules
 * read them: what counts as "a retry is wanted" is part of v1's meaning, not a utility borrowed from
 * live code. Copied verbatim from M3's `rules.ts`.
 */
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import {
  attemptsRemain,
  GLOBAL_RUN_CAP,
  hasEnded,
  planOf,
  PROJECT_RUN_CAP,
  provesTheExit,
  reportOf,
  taskOf,
  type RouterSnapshotV1,
  type RouterVerdict
} from './ruleset-v1-rules'

/**
 * M3's three retry predicates, frozen here because v1's `retry-run` rule reads them. They are part of
 * v1's meaning (what counts as "a retry is wanted"), not utilities borrowed from live code.
 */
export function retryWanted(snapshot: RouterSnapshotV1, trigger: RouterTrigger): boolean {
  const task = taskOf(snapshot)
  return (
    trigger.kind === 'run-ended' &&
    provesTheExit(trigger.cause) &&
    // A run the watchdog stopped is retried only when someone asks: the watchdog fired because the
    // attempt was failing, and an automatic second attempt would spend the task's last one on the
    // same failure. v1 learned this in M4 (C-M4-22) and carries the fact; the trigger's own summary
    // cannot say who killed the process, so v1 asks its host for the fact instead.
    snapshot.watchdogEnded !== true &&
    snapshot.projectPermission !== 'full' &&
    hasEnded(snapshot.targetRun) &&
    reportOf(snapshot) === null &&
    task !== null &&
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
  snapshot: RouterSnapshotV1,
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
    default:
      return null
  }
}

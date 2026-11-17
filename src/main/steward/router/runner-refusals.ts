import type { DispatchResult } from '../dispatch/dispatch-task'
import type { ActionContext, SubmitOutcome } from './runner-context'

/**
 * What a dispatch that refused is recorded as (design §2.2 step 1). A refusal is a person's
 * question — the host is at its live-terminal cap, the day is out of budget, or the build cannot map
 * the permission — so each one becomes a conclusion naming the reason, never a silent no-op.
 */
export function refusal(
  ctx: ActionContext,
  taskId: string,
  result: Extract<DispatchResult, { refused: unknown }>
): SubmitOutcome {
  // A budget refusal wrote nothing and started nothing: the run the attempt would have replaced
  // keeps its own ending, and the conclusion names the cap so a person can see what to lift.
  if (result.refused === 'budget') {
    const { scope, spentUsd, capUsd } = result.budget
    return ctx.fail(
      `today's ${scope} budget is spent ($${spentUsd.toFixed(2)} of $${capUsd.toFixed(2)}); no attempt was started`,
      null,
      taskId
    )
  }
  const run = ctx.deps.store.findRunByDecisionId(ctx.decisionId)
  const detail =
    result.refused === 'host_pressure'
      ? 'the host refused the dispatch: it is at its live-terminal limit'
      : 'the dispatch asked for a permission this build cannot map'
  return ctx.fail(detail, run?.id ?? null, taskId)
}

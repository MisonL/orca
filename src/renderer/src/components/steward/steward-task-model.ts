/**
 * The project ledger by task (R11B-4), and the two facts each row must tell apart (§6.5, R11B-5/6):
 *
 *  - completion — `accepted` is the only conclusion that means done; a `finished` process is only
 *    "Process exited". One `isAcceptedOutcome` predicate, shared with the ledger's `isTaskAccepted`.
 *  - permission — the permission a dispatch actually ran with, read from the decision that produced
 *    the run, kept separate from the project-level tier the header shows.
 *
 * Pure functions only: the pane renders what these return. They live apart from
 * `steward-ledger-model.ts` because that file is already at the lint file-size limit, and they are
 * one subject — the task view — rather than another ordering rule.
 */
import type {
  StewardDecisionView,
  StewardRunOutcomeView,
  StewardRunView,
  StewardTaskView
} from '../../../../shared/steward-view-types'
import { isAcceptedOutcome } from '../../../../shared/steward-view-types'
import { SENSITIVE_PLACEHOLDER } from '../../../../shared/steward-decision-view'
import { translate } from '@/i18n/i18n'
import { permissionLevelLabel, runStateLabel } from './steward-ledger-model'

/** One task and its attempts, in the order they ran. */
export type StewardAttemptChain = {
  task: StewardTaskView
  /** The task's runs, oldest attempt first. */
  runs: StewardRunView[]
}

export type StewardSessionGroups = {
  attempts: StewardAttemptChain[]
  /**
   * Runs the task table does not hold. A session nobody dispatched belongs here; so does a run whose
   * task row the ledger lost, because this view cannot tell the two apart and must not guess.
   */
  undispatched: StewardRunView[]
}

/**
 * The ledger by task, with no inference beyond one rule: a run is one of a task's attempts exactly
 * when its `taskId` names a task in `tasks`. Nothing else is consulted — not `ptyId`, not the launch
 * command, not the env marker (R11-9): the schema-valid rule is the task row.
 *
 * Within a task the runs are ordered by `startedAt`. `attemptOf` cannot break a tie or reorder a
 * chain — a dispatch writes its run before it spawns, and a retry's predecessor may receive its end
 * event after the retry has started, so the timestamps are the only ordering that shows attempts in
 * the order they began. A run whose `attemptOf` names a run outside its own chain stays where its
 * start time puts it and is labelled as such (`runAttemptLabel`), because the row is a fact even when
 * the chain is not clean.
 */
export function groupProjectSessions(
  runs: readonly StewardRunView[],
  tasks: readonly StewardTaskView[]
): StewardSessionGroups {
  const taskById = new Map(tasks.map((task) => [task.id, task]))
  const runsByTask = new Map<string, StewardRunView[]>()
  const undispatched: StewardRunView[] = []
  for (const run of runs) {
    if (!taskById.has(run.taskId)) {
      undispatched.push(run)
      continue
    }
    const chain = runsByTask.get(run.taskId) ?? []
    chain.push(run)
    runsByTask.set(run.taskId, chain)
  }
  const attempts = tasks
    .filter((task) => runsByTask.has(task.id))
    .map((task) => ({
      task,
      runs: (runsByTask.get(task.id) ?? []).toSorted(
        (left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id)
      )
    }))
    // Newest task first, the same "most recent activity" order the project list uses (§8).
    .toSorted((left, right) => right.task.createdAt - left.task.createdAt)
  return {
    attempts,
    // The caller's order is the pane's order (most recently touched first), and this block has no
    // other ordering fact to offer: re-sorting here would silently disagree with the rows beside it.
    undispatched
  }
}

/**
 * "Attempt N" for one run of a chain, counting from one in start order. When the run names a
 * predecessor outside its own chain, the label says so rather than claiming a clean hand-off.
 */
export function runAttemptLabel(run: StewardRunView, chain: StewardAttemptChain): string {
  const position = chain.runs.findIndex((candidate) => candidate.id === run.id) + 1
  if (run.attemptOf !== null && !chain.runs.some((candidate) => candidate.id === run.attemptOf)) {
    return translate(
      'auto.components.steward.steward.ledger.model.attemptBroken',
      'Attempt {{value0}} · replaces a run not in this chain',
      { value0: position }
    )
  }
  return translate('auto.components.steward.steward.ledger.model.attempt', 'Attempt {{value0}}', {
    value0: position
  })
}

/** A run's completion wording, and the tone the row paints it with. */
export type StewardRunOutcomeLabel = { text: string; tone: 'done' | 'exited' | 'open' }

/**
 * §6.5 / R11B-6: a run is "Done" only once its conclusion is `accepted`. A `finished` process with
 * any other conclusion — or none — is "Process exited" and nothing more: the process fact says the
 * agent stopped, not that the work was accepted. Every other state keeps its ledger word.
 */
export function runOutcomeLabel(
  run: StewardRunView,
  outcome: StewardRunOutcomeView | undefined
): StewardRunOutcomeLabel {
  if (isAcceptedOutcome(outcome?.outcome)) {
    return {
      text: translate('auto.components.steward.steward.ledger.model.outcomeAccepted', 'Done'),
      tone: 'done'
    }
  }
  // An empty run id is a dispatch the ledger booked but never took over (no pty backfill), so it has
  // no process to speak for and must not read as one that exited (§6.5: only `accepted` is done).
  if (run.state === 'finished' && run.ptyId !== '') {
    return {
      text: translate(
        'auto.components.steward.steward.ledger.model.processExited',
        'Process exited'
      ),
      tone: 'exited'
    }
  }
  return { text: runStateLabel(run.state), tone: 'open' }
}

/**
 * The conclusion in words, for a row that has one but is not done — the one state a person must act
 * on is `evidence-passed` ("awaiting you"). `null` when there is nothing to add to the state word.
 */
export function runOutcomeNote(outcome: StewardRunOutcomeView | undefined): string | null {
  switch (outcome?.outcome) {
    // A done row and a row with no outcome at all both add nothing to the state word.
    case undefined:
    case 'accepted':
      return null
    case 'evidence-passed':
      return translate(
        'auto.components.steward.steward.ledger.model.outcomeEvidencePassed',
        'Evidence passed, awaiting you'
      )
    case 'rejected':
      return translate('auto.components.steward.steward.ledger.model.outcomeRejected', 'Rejected')
    case 'failed':
      return translate('auto.components.steward.steward.ledger.model.outcomeFailed', 'Failed')
    case 'not-verified':
      return translate(
        'auto.components.steward.steward.ledger.model.outcomeNotVerified',
        'Not verified'
      )
  }
}

/**
 * R11B-6: a task is done when any of its runs was accepted — the view's half of
 * `isTaskAccepted`, reading the same `accepted` predicate from `shared`.
 */
export function taskAcceptedLabel(
  runs: readonly StewardRunView[],
  outcomes: ReadonlyMap<string, StewardRunOutcomeView>
): string {
  const done = runs.some((run) => isAcceptedOutcome(outcomes.get(run.id)?.outcome))
  return done
    ? translate('auto.components.steward.steward.ledger.model.outcomeAccepted', 'Done')
    : translate('auto.components.steward.steward.ledger.model.outcomeNotDone', 'Not done yet')
}

/** A task's name: its masked goal is not shown as a placeholder name, so the row says it is hidden. */
export function taskSummaryLabel(task: Pick<StewardTaskView, 'summary'>): string {
  return task.summary === SENSITIVE_PLACEHOLDER
    ? translate('auto.components.steward.steward.ledger.model.goalHidden', 'Goal hidden')
    : task.summary
}

function dispatchPermissionLabel(effective: string): string {
  switch (effective) {
    case 'default':
      return translate('auto.components.steward.steward.ledger.model.effectiveDefault', 'Default')
    case 'acceptEdits':
      return translate(
        'auto.components.steward.steward.ledger.model.effectiveAcceptEdits',
        'Accept edits'
      )
    case 'full-access':
      return translate(
        'auto.components.steward.steward.ledger.model.effectiveFullAccess',
        'Full access'
      )
    default:
      return translate('auto.components.steward.steward.ledger.model.effectiveUnknown', 'Unknown')
  }
}

/**
 * R11B-5: the permission a run's dispatch actually ran with, read from the decision that produced
 * it (`produced.dispatch.runId`). The values are facts, so they survive the default masking of
 * `produced`. `limit` matters: `listDecisions` answers the newest fifty judgements, so a run whose
 * dispatch is older than that window reads as "not recorded" even though the decision exists —
 * a stated absence, never a guess.
 */
export function runPermissionLabel(
  run: StewardRunView,
  decisions: readonly StewardDecisionView[]
): string {
  const dispatch = decisions.find((decision) => decision.produced?.dispatch?.runId === run.id)
    ?.produced?.dispatch
  if (dispatch?.permission === undefined) {
    return translate(
      'auto.components.steward.steward.ledger.model.permissionNotRecorded',
      'This run ran with: Not recorded'
    )
  }
  const requested = dispatch.permission.requested
  return translate(
    'auto.components.steward.steward.ledger.model.permissionRecorded',
    'This run ran with: {{value0}} · asked for {{value1}}',
    {
      value0: dispatchPermissionLabel(dispatch.permission.effective),
      value1:
        requested === 'restricted'
          ? permissionLevelLabel('restricted')
          : permissionLevelLabel('standard')
    }
  )
}

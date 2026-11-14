import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import { NOW, seedTask, state } from './runner.test-support'
import { seedPassingRun } from './runner-repos.test-support'

/**
 * The seeds that write ledger rows: an ended run, a plan-less hand-started run, a planned run with
 * no report, the trigger that follows one, and a card waiting for a person. Kept apart from
 * `runner.test-support` so neither file outgrows the `max-lines` budget; the seeds that also write
 * git history live in `runner-repos.test-support`.
 */

/**
 * A run whose exit is provable is an ended row; `signaled`/`unknown` leave it in flight, exactly as
 * M1 does. Neither writes a report, so the judge rejects it.
 */
export function seedEndedRun(runId: string, cause: string | null): void {
  // A trigger may be delivered twice in one test; the row is a fixture, so seeding it is idempotent.
  if (state.store.getRun(runId) !== null) {
    return
  }
  seedTask(state.store, 1)
  state.store.startRun({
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
  state.store.appendEvent({ runId, kind: 'prompt', payload: '{}', at: NOW })
  if (cause === 'exited' || cause === 'operator_close') {
    state.store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
  }
}

/**
 * The same ended run, but on a task row with no stored plan (`acceptanceJson: null`): the shape a
 * session started by hand leaves behind. The task is created through `createTask`, whose
 * `acceptance` text still names the criteria — only the machine-readable plan is missing.
 */
export function seedPlanlessRun(
  target: LedgerStore,
  runId: string,
  permissionLevel: 'standard' | 'restricted' = 'standard'
): void {
  target.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel })
  if (target.listTasks().every((task) => task.projectId !== 'p1')) {
    target.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: 'pnpm test passes' })
  }
  target.startRun({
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
  target.appendEvent({ runId, kind: 'prompt', payload: '{}', at: NOW })
  target.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
}

/** A run on a planned task that ended with a provable exit and no report. */
export function seedPlannedEndedRun(target: LedgerStore, runId: string): void {
  seedTask(target, 1)
  target.startRun({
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
  target.appendEvent({ runId, kind: 'prompt', payload: '{}', at: NOW })
  target.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })
}

/** The trigger for a run that ended, seeding the row (and the evidence) its shape implies. */
export function runEnded(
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
 * What a dispatch leaves behind: the decision that started `runId`, and the `started` event naming
 * it. This pair — not the task's plan — is what makes a run the router's to re-ask at boot.
 */
export function markDispatched(store: LedgerStore, runId: string): void {
  const claim = store.claimTrigger({
    projectId: 'p1',
    taskId: 't1',
    runId,
    triggerId: `seed-dispatch:${runId}`,
    inputJson: '{}'
  })
  store.settleDecision(claim.id, {
    rule: 'dispatch-task',
    verdictKind: 'dispatch',
    reason: 'seeded dispatch',
    producedJson: JSON.stringify({
      dispatch: {
        runId,
        taskId: 't1',
        goal: 'g',
        readonly: false,
        agent: 'claude',
        worktreeId: '/w'
      }
    }),
    snapshotJson: '{}',
    snapshotDigest: 'd',
    ruleVersion: 1
  })
  store.appendEvent({
    runId,
    kind: 'started',
    payload: JSON.stringify({ decisionId: claim.id }),
    at: NOW
  })
}

/**
 * A card waiting for a person, plus the decision it belongs to. The card is addressed the way
 * `answerPending` records it — `event:<id>` — because that id is the only stable name a project event
 * row has.
 */
export function seedCard(input: {
  runId: string
  kind: 'evidence-passed' | 'router-error' | 'interrupted'
}): {
  eventId: number
  decisionId: number
} {
  const claim = state.store.claimTrigger({
    projectId: 'p1',
    taskId: 't1',
    runId: input.runId,
    triggerId: `seed-card:${input.kind}:${input.runId}`,
    inputJson: '{}'
  })
  state.store.settleDecision(claim.id, {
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
  state.store.appendProjectEventOnce({
    projectId: 'p1',
    kind: input.kind,
    dedupeKey: key,
    runId: input.runId,
    taskId: 't1',
    payload: JSON.stringify({ detail: 'a seeded card' })
  })
  const card = state.store.listProjectEvents('p1').find((event) => event.dedupeKey === key)
  if (card === undefined) {
    throw new Error('the seeded card is missing')
  }
  return { eventId: card.id, decisionId: claim.id }
}

/**
 * 成果段's pure rule (design §10, M4 Task 1): what the steward actually produced, in five states.
 *
 * The whole point of this module is that **nothing here is the worker's own account**. Every number
 * is read from what the ledger recorded — `command` events the run executed through `orca steward
 * verify`, and the change set the acceptance step computed from git. A worker that says it changed
 * five files but never touched the repository produces zero here, and that is the rule, not a bug.
 *
 * Five states, in this order, first match wins (design §10's table):
 *   accepted      → an accepted outcome exists (`isAcceptedOutcome`)
 *   awaiting-review → a report exists, evidence passed, and nobody has answered the card yet
 *   running       → the run is in flight
 *   retrying      → a failure was concluded and an attempt remains
 *   abandoned     → everything else (attempts spent, or a person gave up)
 *
 * Ordering matters: an accepted task whose run row still says `finished` is *accepted*, not
 * *running*; and a task with a failure conclusion that still has attempts left is *retrying*, not
 * *abandoned*.
 */
import {
  isAcceptedOutcome,
  isPendingProjectEventView,
  isPendingRunView,
  type StewardProjectEventView,
  type StewardRunOutcomeKind,
  type StewardRunView
} from './steward-view-types'

/** The five outcomes the section groups rows into (design §10). */
export type OutcomeState = 'accepted' | 'awaiting-review' | 'running' | 'retrying' | 'abandoned'

/** What a row cites as its evidence: counts of recorded facts, never prose. */
export type OutcomeEvidence = {
  /** `command` events this run recorded through `orca steward verify`. */
  commands: number
  /** Files the acceptance step's change set held. */
  filesChanged: number
  /** Line counts from that same change set; 0 when git could not be read. */
  insertions: number
  deletions: number
}

/** One task as the section shows it. */
export type OutcomeRow = {
  projectId: string
  taskId: string
  title: string
  state: OutcomeState
  /** Which attempt this row describes: 1 for a task that never retried. */
  attempt: number
  evidence: OutcomeEvidence
  /** Set only when a run ended and a branch/diff exists; never guessed from the goal text. */
  branch: string | null
  prUrl: string | null
}

/** The ledger facts one row is projected from. */
export type OutcomeTaskInput = {
  task: { id: string; projectId: string; goal: string; attemptCount: number }
  /** This task's runs, newest last or first doesn't matter: the projection sorts. */
  runs: readonly OutcomeRunInput[]
  projectEvents: readonly StewardProjectEventView[]
}

export type OutcomeRunInput = {
  run: Pick<StewardRunView, 'id' | 'state' | 'taskId' | 'handled' | 'startedAt' | 'endedAt'>
  outcome: StewardRunOutcomeKind | null
  /** How many `command` events the ledger recorded for this run. */
  commandCount: number
  /** The acceptance step's change set, or null when git could not be read. */
  changed: { files: number; insertions: number; deletions: number } | null
  /** Whether a worker report event exists for this run. */
  hasReport: boolean
  /** Whether the evidence gate passed (the report was accepted against its evidence). */
  evidencePassed: boolean
  branch: string | null
  prUrl: string | null
}

/** The attempt cap the ledger's retry rule uses (M3 `MAX_ATTEMPTS` is one retry, i.e. two attempts). */
export const MAX_ATTEMPTS = 2

/**
 * One task's state, by the five-state table. Extracted so the component and its tests read the same
 * predicate — a second copy of this chain is how the two drift.
 */
export function outcomeStateOf(input: {
  outcome: StewardRunOutcomeKind | null
  runState: StewardRunView['state'] | null
  hasReport: boolean
  evidencePassed: boolean
  attempt: number
  maxAttempts?: number
}): OutcomeState {
  const cap = input.maxAttempts ?? MAX_ATTEMPTS
  if (isAcceptedOutcome(input.outcome)) {
    return 'accepted'
  }
  // A report that passed its evidence and still waits for a person is the section's top highlight:
  // it is finished work nobody has looked at, not work in progress.
  if (
    input.hasReport &&
    input.evidencePassed &&
    input.runState !== null &&
    !inFlight(input.runState)
  ) {
    return 'awaiting-review'
  }
  if (input.runState !== null && inFlight(input.runState)) {
    return 'running'
  }
  if (input.attempt < cap) {
    return 'retrying'
  }
  return 'abandoned'
}

/** The states a run can be in and still be a live attempt (mirrors the ledger's in-flight set). */
function inFlight(state: StewardRunView['state']): boolean {
  return state === 'launching' || state === 'running' || state === 'recovering'
}

/**
 * Every task as a row, grouped later by the component. Tasks with no runs at all are skipped: a
 * task row exists before its first run only for the length of one dispatch transaction.
 */
export function projectOutcomes(tasks: readonly OutcomeTaskInput[]): OutcomeRow[] {
  const rows: OutcomeRow[] = []
  for (const input of tasks) {
    const row = projectOne(input)
    if (row !== null) {
      rows.push(row)
    }
  }
  return rows
}

function projectOne(input: OutcomeTaskInput): OutcomeRow | null {
  const runs = [...input.runs].sort((left, right) => left.run.startedAt - right.run.startedAt)
  const latest = runs.at(-1)
  if (latest === undefined) {
    return null
  }
  // The attempt a row describes is the newest one; an earlier attempt's numbers are history, and
  // reporting them as the task's output would credit work that was thrown away.
  const evidence = {
    commands: latest.commandCount,
    filesChanged: latest.changed?.files ?? 0,
    insertions: latest.changed?.insertions ?? 0,
    deletions: latest.changed?.deletions ?? 0
  }
  return {
    projectId: input.task.projectId,
    taskId: input.task.id,
    title: input.task.goal,
    state: outcomeStateOf({
      outcome: latest.outcome,
      runState: latest.run.state,
      hasReport: latest.hasReport,
      evidencePassed: latest.evidencePassed,
      attempt: input.task.attemptCount
    }),
    attempt: Math.max(1, input.task.attemptCount + 1),
    evidence,
    branch: latest.branch,
    prUrl: latest.prUrl
  }
}

/**
 * The two groups the section renders: outcomes (accepted / awaiting-review / abandoned, in the
 * 成果段) and in-progress (running / retrying, which goes in its own section above).
 */
export function splitOutcomeGroups(rows: readonly OutcomeRow[]): {
  outcomes: OutcomeRow[]
  inProgress: OutcomeRow[]
} {
  const outcomes: OutcomeRow[] = []
  const inProgress: OutcomeRow[] = []
  for (const row of rows) {
    if (row.state === 'running' || row.state === 'retrying') {
      inProgress.push(row)
    } else {
      outcomes.push(row)
    }
  }
  return { outcomes, inProgress }
}

/**
 * Whether a project event is one a person still owes an answer to. Re-exported through this module
 * so the section and the briefing cannot disagree about what "waiting" means.
 */
export function isAwaitingAnswer(event: StewardProjectEventView): boolean {
  return isPendingProjectEventView(event)
}

/** Same predicate for runs, re-exported for the same reason. */
export function isAwaitingAnswerRun(run: StewardRunView): boolean {
  return isPendingRunView(run)
}

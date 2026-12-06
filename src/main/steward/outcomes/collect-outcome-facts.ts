/**
 * 成果段's ledger-side assembly (design §10, M4 Task 1): turn the ledger's rows into the inputs the
 * view's pure projection reads.
 *
 * Two rules the rest of M1–M3 already established, restated here because this is the first place
 * that reads them together:
 *
 * 1. **Nothing is the worker's account.** A row's numbers come from `command` events (what the run
 *    actually executed through `orca steward verify`) and from git (what actually changed). A report
 *    that says "changed five files" while git shows zero produces zero.
 * 2. **Unreadable is not empty.** When git cannot be asked for the change set, `changed` is `null`
 *    and the projection reports `filesChanged: 0`; the row does not claim "no changes".
 *
 * The evidence gate's verdict is read from the run's outcome: `evidence-passed`, `accepted` and
 * `not-verified` are the states a report can reach *after* the evidence step judged it. A `failed`
 * outcome without a report is the run never producing one.
 */
import type { ChangedFiles } from '../router/changed-files'
import type { LedgerStore } from '../ledger/store'
import type { RunState, StewardEvent } from '../ledger/types'

/** What the assembly needs from git; injected so tests need no repository. */
export type OutcomeGitReader = {
  /** Repo-relative paths + completeness, exactly as the acceptance step computes them. */
  changed: (cwd: string, baseSha: string) => Promise<ChangedFiles>
  /** Line counts for `changed`'s paths; null when git could not answer. */
  lines: (
    cwd: string,
    baseSha: string
  ) => Promise<{ files: number; insertions: number; deletions: number } | null>
  /** The branch a checkout is on, or null when git could not answer (a plain directory has none). */
  branch: (cwd: string) => Promise<string | null>
}

export type OutcomeTaskFacts = {
  taskId: string
  projectId: string
  goal: string
  attemptCount: number
  runs: {
    runId: string
    state: RunState
    handled: boolean
    startedAt: number
    endedAt: number | null
    outcome: 'evidence-passed' | 'accepted' | 'rejected' | 'failed' | 'not-verified' | null
    commandCount: number
    hasReport: boolean
    changed: { files: number; insertions: number; deletions: number } | null
    branch: string | null
    prUrl: string | null
  }[]
}

/** The outcomes after which a report exists and the evidence step let it through. */
const EVIDENCE_PASSED: ReadonlySet<string> = new Set(['evidence-passed', 'accepted'])

/**
 * One git read per run is up to three spawns. This bound is process-wide on purpose: the panel
 * emits overlapping refreshes (every ledger change bumps the refresh key, and the IPC layer does
 * not single-flight), so a per-call pool would put 4×N git chains in flight exactly when git is
 * busiest. Four total keeps a large ledger's refresh responsive without flooding git.
 */
const RUN_READ_CONCURRENCY = 4
let runReadsInFlight = 0
const runReadWaiters: (() => void)[] = []

/**
 * A run's checkout may sit on a NAS or a since-unmounted volume, where `git` can hang forever. An
 * unbounded read would hold its process-wide slot until the process dies; four such runs starve
 * every later refresh. Each git call is raced against this budget and degrades to the honest
 * "unreadable" answer (changed null, no branch). The abandoned promise keeps a catch so its
 * eventual rejection cannot surface as unhandled.
 */
const RUN_GIT_READ_TIMEOUT_MS = 10_000

function withGitReadBudget<T>(read: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), RUN_GIT_READ_TIMEOUT_MS)
  })
  read.catch(() => undefined)
  return Promise.race([read, budget]).finally(() => clearTimeout(timer))
}

async function withRunReadSlot<T>(read: () => Promise<T>): Promise<T> {
  if (runReadsInFlight >= RUN_READ_CONCURRENCY) {
    // The releaser hands its slot over directly (counter unchanged); do not take another.
    await new Promise<void>((resolve) => runReadWaiters.push(resolve))
  } else {
    runReadsInFlight += 1
  }
  try {
    return await read()
  } finally {
    // Hand the slot to the next waiter synchronously; only an empty queue frees it. Decrementing
    // first would reopen a window where a microtask could slip in and oversubscribe the pool.
    const next = runReadWaiters.shift()
    if (next === undefined) {
      runReadsInFlight -= 1
    } else {
      next()
    }
  }
}

/**
 * Read every task with at least one run. `git` may be null: the section still lists the rows, with
 * file counts zero and `changed: null` — the honest answer when git cannot be asked.
 */
export async function collectOutcomeTaskFacts(input: {
  store: LedgerStore
  git: OutcomeGitReader | null
}): Promise<OutcomeTaskFacts[]> {
  const { store } = input
  const tasks = store.listTasks()
  const runs = store.listRuns({})
  const byTask = new Map<string, typeof runs>()
  for (const run of runs) {
    const list = byTask.get(run.taskId) ?? []
    list.push(run)
    byTask.set(run.taskId, list)
  }
  const planned = tasks.flatMap((task) => {
    const taskRuns = byTask.get(task.id) ?? []
    return taskRuns.length === 0 ? [] : [{ task, taskRuns }]
  })
  // One shared pool across every task and every overlapping refresh: many small tasks were as
  // slow as the longest task chain when this was serial, and `Promise.all` keeps the result array
  // indexed, so run order survives the parallelism.
  const rows = await Promise.all(
    planned
      .flatMap((entry) => entry.taskRuns)
      .map((run) => withRunReadSlot(() => runFacts(store, run, input.git)))
  )
  let cursor = 0
  return planned.map(({ task, taskRuns }) => {
    const runRows = rows.slice(cursor, cursor + taskRuns.length)
    cursor += taskRuns.length
    return {
      taskId: task.id,
      projectId: task.projectId,
      goal: task.goal,
      attemptCount: task.attemptCount,
      runs: runRows
    }
  })
}

async function runFacts(
  store: LedgerStore,
  run: ReturnType<LedgerStore['listRuns']>[number],
  git: OutcomeGitReader | null
): Promise<OutcomeTaskFacts['runs'][number]> {
  // One event read feeds both questions: how many commands the run recorded, and whether it left a
  // report. `listEvents` is ascending, and only the newest commands matter for the count.
  const events = store.listEvents(run.id)
  const commandCount = events.filter((event) => event.kind === 'command').length
  const hasReport = events.some((event) => event.kind === 'report')
  const outcome = store.getOutcome(run.id)
  const changed = await changeSetOf(run.cwd, run.baseSha ?? '', git)
  return {
    runId: run.id,
    state: run.state,
    handled: run.handled,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    outcome: outcome?.outcome ?? null,
    commandCount,
    hasReport,
    changed,
    branch: await stewardBranchOf(run.cwd, git),
    // No PR is opened by the steward in M4 (§7: 不自动合并): the branch is the deliverable, and a
    // person opens whatever review they want from it.
    prUrl: null
  }
}

/** The steward branch this run's workspace is on, or null: the worker's word never names a branch. */
async function stewardBranchOf(cwd: string, git: OutcomeGitReader | null): Promise<string | null> {
  const branch = git === null ? null : await withGitReadBudget(git.branch(cwd), null)
  return branch !== null && /^steward\/[0-9a-f]{8}$/.test(branch) ? branch : null
}

async function changeSetOf(
  cwd: string,
  baseSha: string,
  git: OutcomeGitReader | null
): Promise<{ files: number; insertions: number; deletions: number } | null> {
  if (git === null || baseSha === '') {
    return null
  }
  const changed = await withGitReadBudget(git.changed(cwd, baseSha), {
    paths: [],
    unreadable: true
  })
  if (changed.unreadable) {
    return null
  }
  const lines = await withGitReadBudget(git.lines(cwd, baseSha), null)
  return {
    files: changed.paths.length,
    insertions: lines?.insertions ?? 0,
    deletions: lines?.deletions ?? 0
  }
}

/** Whether the evidence step let this run's report through. Exported for the assembly's tests. */
export function evidencePassedFor(outcome: string | null): boolean {
  return outcome !== null && EVIDENCE_PASSED.has(outcome)
}

/** Where a run's report event would be, for callers that only have the event list. */
export function hasReportEvent(events: readonly StewardEvent[]): boolean {
  return events.some((event) => event.kind === 'report')
}

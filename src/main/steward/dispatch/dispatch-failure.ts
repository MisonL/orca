import { isPendingProjectEventKind, isPendingRunState } from '../../../shared/steward-view-types'
import { emitStewardChanged } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import { isLookRun } from '../look/look-identity'
import type { DispatchArguments } from './dispatch-task'

/** One attempt's run and the name its terminal was allocated: what a card and a close both need. */
export type LaunchPlan = {
  store: LedgerStore
  args: DispatchArguments
  runId: string
  /** The terminal this attempt was allocated; what a close by the caller still names. */
  handle: string
}

/**
 * The dispatcher's failure vocabulary: the record a launch that could not be claimed leaves behind.
 * Split from `dispatch-task.ts` so the flow file stays about the flow; every writer here shares one rule
 * — a run gets one card, and an ending someone else wrote is kept, never rewritten.
 *
 * End a launch that produced no process. `failed` because the ledger's terminal states only describe
 * runs something started: leaving it `launching` would make boot try to recover a run whose process
 * never existed, and `needs-human` would ask a person about nothing.
 *
 * The attempt the run was booked with is given back in the same commit (`rollbackUnstartedAttempt`):
 * booking counts against `MAX_ATTEMPTS` (design §2.2), so a host that defers must not spend the
 * task's only retry on a run that never existed.
 *
 * A run whose fate someone already decided is left alone: this dispatch does not rewrite it.
 */
export function endUnstartedRun(
  store: LedgerStore,
  run: StewardRunSummary | null,
  detail: Record<string, unknown>
): void {
  if (run === null || run.state !== 'launching') {
    return
  }
  if (store.rollbackUnstartedAttempt(run.id, detail)) {
    emitStewardChanged('run')
    return
  }
  // The rollback refused, so this caller's snapshot is stale in the one way that matters: the run
  // gained a terminal (the launch took over after the snapshot was read) or someone ended it. In the
  // first case the process is real and writing `failed` would make the ledger deny a run that is
  // running; in the second the ending is someone else's to keep. Both leave the row as it is and
  // record only a trace — the run's own ending is its card.
  const current = store.getRun(run.id)
  if (current === null || current.ptyId !== '' || current.state !== 'launching') {
    if (current !== null) {
      const text = `run ${run.id}: ${runFate(current)}; the unstarted-launch rollback was skipped`
      try {
        store.addProjectNote(current.projectId, text)
        emitStewardChanged('project', current.projectId)
      } catch (noteError) {
        console.error(`[steward] ${text}; the note could not be written:`, noteError)
      }
    }
    return
  }
  // Still launching with no terminal after the rollback refused: the launch really did produce
  // nothing, so the ending is recorded with the caller's own detail.
  const at = Date.now()
  store.finishRun(run.id, 'failed', at, { kind: 'failed', payload: JSON.stringify(detail), at })
  emitStewardChanged('run')
}

/**
 * Close a terminal nothing has claimed and end its run — one card for one launch. A run someone ended
 * meanwhile keeps its own ending as the card; a run still launching gets a `launch-failed`
 * (`unclaimed-launch`). When the close itself fails the terminal may still be running, so the run is
 * kept `needs-human` instead: `failed` would claim an ending nobody observed.
 */
export async function releaseUnclaimed(
  store: LedgerStore,
  plan: LaunchPlan,
  current: StewardRunSummary | null,
  cause: unknown,
  reason = 'unclaimed-launch'
): Promise<void> {
  if (!(await closeTerminal(plan))) {
    if (current?.state === 'launching') {
      keepUnreleased(store, plan, errorMessage(cause))
    } else {
      noteRunTrouble(
        store,
        plan.args,
        plan.runId,
        `${runFate(current)}; the terminal ${plan.handle} could not be closed`,
        cause
      )
    }
    return
  }
  if (current?.state === 'launching') {
    endUnstartedRun(store, current, {
      reason,
      handle: plan.handle,
      ...(cause === null ? {} : { detail: errorMessage(cause) })
    })
    // One card per run, and this is it: "a launch failed before it could become a run". The router's
    // `router-error` for the same run would be the second card for one question.
    writeLaunchFailedCard(plan, reason)
    return
  }
  noteRunTrouble(
    store,
    plan.args,
    plan.runId,
    `${runFate(current)}; closed the terminal ${plan.handle}`,
    cause
  )
}

/**
 * A run that ended before this launch failed may have ended with nothing for a person to see — a
 * `failed` row from a path that writes no card. This dispatch's failure is then that run's card, and it
 * writes one without touching the ending. Whether the run already owns a card is the ledger's answer:
 * `needs-human` is itself a card, and any pending project event naming the run is one. Returns whether
 * a card was written here. A run that cannot be read back has no owner to attach a card to.
 */
export function ensureRunOwnsACard(plan: LaunchPlan, run: StewardRunSummary | null): boolean {
  if (run === null || isPendingRunState(run.state)) {
    return false
  }
  const owns = plan.store
    .listProjectEvents(plan.args.projectId)
    .some((event) => event.runId === plan.runId && isPendingProjectEventKind(event.kind))
  if (owns) {
    return false
  }
  return writeLaunchFailedCard(plan, 'ended-before-launch')
}

/** Why a run is not the one this launch is waiting for: its state, or that nothing could be read. */
export function runFate(run: StewardRunSummary | null): string {
  return run === null
    ? 'the run could not be read back'
    : `the run became ${run.state} instead of staying launching`
}

/**
 * A run-level trace with no card of its own. The ledger's `note` kind is the only honest place for
 * "the ledger and the process disagreed for a moment": every card kind means a person is owed an
 * answer, and none of them describes a launch that is running as recorded.
 */
export function noteRunTrouble(
  store: LedgerStore,
  args: DispatchArguments,
  runId: string,
  text: string,
  error?: unknown
): void {
  const detail = error === undefined ? text : `${text} (${errorMessage(error)})`
  try {
    store.addProjectNote(args.projectId, `run ${runId}: ${detail}`)
    emitStewardChanged('project', args.projectId)
  } catch (noteError) {
    console.error(`[steward] run ${runId}: ${detail}; the note could not be written:`, noteError)
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The terminal this attempt started, closed. Its own name is the only one that still works. */
async function closeTerminal({ args, handle }: LaunchPlan): Promise<boolean> {
  try {
    await args.runtime.closeTerminal(handle)
  } catch {
    return false
  }
  return true
}

/** The launch could not be closed, so its ending is unproven: a person decides, with the reason recorded. */
function keepUnreleased(store: LedgerStore, plan: LaunchPlan, cause: string): void {
  store.finishRun(plan.runId, 'needs-human', Date.now(), {
    kind: 'failed',
    payload: JSON.stringify({ reason: 'launch-unreleased', handle: plan.handle, cause }),
    at: Date.now()
  })
  emitStewardChanged('run')
  noteRunTrouble(
    store,
    plan.args,
    plan.runId,
    `the launch could not be released: the terminal ${plan.handle} could not be closed`,
    cause
  )
}

/** The one visible card a launch failure writes; `launch-failed` is a pending project event kind. */
function writeLaunchFailedCard(plan: LaunchPlan, reason: string): boolean {
  const { args, runId } = plan
  // A look owes nobody an answer (M5 §4.8): its launch failure pauses the day's look instead.
  if (isLookRun(plan.store, runId)) {
    return false
  }
  plan.store.appendProjectEventOnce({
    projectId: args.projectId,
    kind: 'launch-failed',
    dedupeKey: `launch-failed:${runId}`,
    payload: JSON.stringify({ reason }),
    runId,
    taskId: args.taskId
  })
  emitStewardChanged('project', args.projectId)
  return true
}

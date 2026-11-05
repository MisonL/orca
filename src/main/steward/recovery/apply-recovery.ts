import { randomUUID } from 'node:crypto'
import type { LedgerStore } from '../ledger/store'
import { withoutResumeArgv, type RecoveryAction } from './plan-recovery'

export type { RecoveryAction }

/** What one action achieved. `detail` is for the log and the console, not for matching on. */
export type RecoveryOutcome = { runId: string; ok: boolean; detail: string }

/** Starts the agent. `true` means a live process is running in `cwd`; `false` or a throw means it is not. */
export type RecoverySpawn = (argv: string[], cwd: string) => Promise<boolean>

/**
 * The ledger records only the env overrides a launch took effect with; authentication is injected
 * by the spawn path. Recovery therefore cannot prove the resumed session belongs to the same
 * account, and says so rather than pretending otherwise.
 */
export const ACCOUNT_CONTEXT_UNVERIFIED = 'account-context-unverified'

/**
 * Carry out the planned recoveries, one at a time, in the order given.
 *
 * Each run is claimed by an attempt id before anything is spawned, so the ledger shows who owned
 * the run; a second action for the same run in one call is refused instead of racing the first.
 * A failure never aborts the loop: the caller gets one outcome per action, in input order.
 */
export async function applyRecovery(
  store: LedgerStore,
  actions: readonly RecoveryAction[],
  spawn: RecoverySpawn
): Promise<RecoveryOutcome[]> {
  const openRunIds = openRunIdsOrError(store)
  const claims = new Map<string, string>()
  const outcomes: RecoveryOutcome[] = []
  for (const action of actions) {
    outcomes.push(await applyOne(store, action, spawn, openRunIds, claims))
  }
  return outcomes
}

async function applyOne(
  store: LedgerStore,
  action: RecoveryAction,
  spawn: RecoverySpawn,
  openRunIds: { ok: true; ids: Set<string> } | { ok: false; error: string },
  claims: Map<string, string>
): Promise<RecoveryOutcome> {
  const { runId } = action
  const attemptId = randomUUID()

  const claimedBy = claims.get(runId)
  if (claimedBy !== undefined) {
    return {
      runId,
      ok: false,
      detail: `duplicate-action: attempt ${attemptId} refused; run already claimed by attempt ${claimedBy}`
    }
  }
  claims.set(runId, attemptId)

  // `needs-human` is a decision, not a dispatch: nothing is spawned, and the run is closed so the
  // next boot does not plan it again.
  if (action.kind === 'needs-human') {
    const marked = markNeedsHuman(store, runId, action.reason, attemptId, 'recovery-declined')
    return {
      runId,
      ok: false,
      detail: `needs-human: ${action.reason}; attempt ${attemptId}${marked}`
    }
  }

  if (!openRunIds.ok) {
    return { runId, ok: false, detail: `${openRunIds.error}; attempt ${attemptId}` }
  }
  if (!openRunIds.ids.has(runId)) {
    // Not open means terminal, finished between planning and here, or never existed. Spawning
    // would resurrect a run the ledger already closed — exactly what needs-human forbids.
    return {
      runId,
      ok: false,
      detail: `not-open: run ${runId} is not recoverable; attempt ${attemptId}`
    }
  }

  try {
    store.setRunState(runId, 'recovering')
  } catch (error) {
    return {
      runId,
      ok: false,
      detail: `recovering-not-marked: ${errorMessage(error)}; attempt ${attemptId}`
    }
  }

  const first = await trySpawn(spawn, action.argv, action.cwd)
  if (first.ok) {
    return recordSuccess(store, action, attemptId, {
      argv: action.argv,
      cwd: action.cwd,
      kind: action.kind,
      fallback: false,
      note: ''
    })
  }

  // A session that refuses to resume can still start fresh in the same cwd. Try that once before
  // handing the run to a person.
  if (action.kind === 'resume') {
    const restartArgv = withoutResumeArgv(action.argv)
    if (restartArgv !== null) {
      const restart = await trySpawn(spawn, restartArgv, action.cwd)
      if (restart.ok) {
        return recordSuccess(store, action, attemptId, {
          argv: restartArgv,
          cwd: action.cwd,
          kind: 'restart',
          fallback: true,
          note: `resume failed (${first.error}); `
        })
      }
      return failToHuman(store, action, attemptId, {
        reason: 'resume-failed',
        error: first.error,
        restartError: restart.error
      })
    }
  }

  return failToHuman(store, action, attemptId, {
    reason: action.kind === 'resume' ? 'resume-failed' : 'restart-failed',
    error: first.error
  })
}

function recordSuccess(
  store: LedgerStore,
  action: Extract<RecoveryAction, { argv: string[] }>,
  attemptId: string,
  spawned: {
    argv: string[]
    cwd: string
    kind: 'resume' | 'restart'
    fallback: boolean
    note: string
  }
): RecoveryOutcome {
  const detail = `${spawned.note}${spawned.kind}: spawned ${spawned.argv.join(' ')} in ${spawned.cwd}; ${ACCOUNT_CONTEXT_UNVERIFIED}; attempt ${attemptId}`
  try {
    store.appendEvent({
      runId: action.runId,
      kind: 'recovery',
      payload: JSON.stringify({
        attemptId,
        kind: spawned.kind,
        argv: spawned.argv,
        cwd: spawned.cwd,
        fallback: spawned.fallback,
        accountContext: 'unverified'
      }),
      at: Date.now()
    })
  } catch (error) {
    // The process is already live; a ledger write failure must not turn that into a failure
    // report. It is surfaced in the detail instead of being dropped.
    return {
      runId: action.runId,
      ok: true,
      detail: `${detail}; event-write-failed:${errorMessage(error)}`
    }
  }
  return { runId: action.runId, ok: true, detail }
}

function failToHuman(
  store: LedgerStore,
  action: Extract<RecoveryAction, { argv: string[] }>,
  attemptId: string,
  failure: { reason: string; error: string; restartError?: string }
): RecoveryOutcome {
  const detail = `${failure.reason}: needs-human; ${failure.error}${
    failure.restartError === undefined ? '' : `; restart: ${failure.restartError}`
  }; attempt ${attemptId}`
  try {
    // State and failure event land in one transaction: a needs-human run always says why.
    store.finishRun(action.runId, 'needs-human', undefined, {
      kind: 'failed',
      payload: JSON.stringify({
        reason: failure.reason,
        attemptId,
        action: action.kind,
        argv: action.argv,
        cwd: action.cwd,
        error: failure.error,
        ...(failure.restartError === undefined ? {} : { restartError: failure.restartError })
      }),
      at: Date.now()
    })
  } catch (error) {
    return {
      runId: action.runId,
      ok: false,
      detail: `${detail}; ledger-not-marked:${errorMessage(error)}`
    }
  }
  return { runId: action.runId, ok: false, detail }
}

async function trySpawn(
  spawn: RecoverySpawn,
  argv: string[],
  cwd: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    return (await spawn(argv, cwd)) ? { ok: true } : { ok: false, error: 'spawn returned false' }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

/** Mark a declined run needs-human; returns a suffix for the detail, never throwing. */
function markNeedsHuman(
  store: LedgerStore,
  runId: string,
  reason: string,
  attemptId: string,
  eventReason: string
): string {
  try {
    store.finishRun(runId, 'needs-human', undefined, {
      kind: 'failed',
      payload: JSON.stringify({ reason: eventReason, cause: reason, attemptId }),
      at: Date.now()
    })
    return ''
  } catch (error) {
    return `; ledger-not-marked:${errorMessage(error)}`
  }
}

/** The open runs, read once per call: an action may only dispatch a run that is still open. */
function openRunIdsOrError(
  store: LedgerStore
): { ok: true; ids: Set<string> } | { ok: false; error: string } {
  try {
    return { ok: true, ids: new Set(store.listOpenRuns().map((run) => run.id)) }
  } catch (error) {
    return { ok: false, error: `ledger-unreadable: ${errorMessage(error)}` }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

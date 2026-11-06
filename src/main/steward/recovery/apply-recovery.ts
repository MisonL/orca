import { randomUUID } from 'node:crypto'
import { emitStewardChanged } from '../ledger/change-notifier'
import { permissionLevelForArgv } from '../ledger/permission-level'
import type { LedgerStore } from '../ledger/store'
import { withoutResumeArgv, type RecoveryAction } from './plan-recovery'

export type { RecoveryAction }

/** What one action achieved. `detail` is for the log and the console, not for matching on. */
export type RecoveryOutcome = { runId: string; ok: boolean; detail: string }

/**
 * Starts the agent with the run's recorded env overrides on top of whatever authentication the
 * spawn path injects. Resolves to the PTY that now holds the session — the run records it so the
 * next boot can tell this process apart from a dead one — or to the empty string when the spawn
 * succeeded but the host could not name its session. `null` or a throw means nothing is running.
 *
 * `worktreeId` is the workspace the run belongs to; empty means the ledger never recorded one and
 * the sink has to fall back to a window-level create.
 */
export type RecoverySpawn = (
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  worktreeId?: string
) => Promise<string | null>

/**
 * The ledger value stamped on a recovery that had no env overrides to replay: with nothing recorded,
 * there is no evidence the resumed session belongs to the same account. A run with overrides is
 * stamped `env-replayed` instead — its env was replayed — but the ledger still cannot prove account
 * parity on its own. Recorded in the recovery event, not in the outcome text.
 */
export const ACCOUNT_CONTEXT_UNVERIFIED = 'account-context-unverified'

/**
 * Carry out the planned recoveries, one at a time, in the order given.
 *
 * Each run is claimed in the ledger by a conditional update before anything is spawned, so a
 * second attempt — in this call or another process — cannot take it too. A failure never aborts
 * the loop: the caller gets one outcome per action, in input order.
 */
export async function applyRecovery(
  store: LedgerStore,
  actions: readonly RecoveryAction[],
  spawn: RecoverySpawn
): Promise<RecoveryOutcome[]> {
  const claims = new Map<string, string>()
  const outcomes: RecoveryOutcome[] = []
  for (const action of actions) {
    outcomes.push(await applyOne(store, action, spawn, claims))
  }
  return outcomes
}

async function applyOne(
  store: LedgerStore,
  action: RecoveryAction,
  spawn: RecoverySpawn,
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

  try {
    if (!store.claimRun(runId, attemptId)) {
      // Gone, finished, archived or needs-human: all of them mean "do not spawn". Spawning here
      // would resurrect a run the ledger already closed.
      return {
        runId,
        ok: false,
        detail: `recovering-not-marked: run ${runId} is not in flight or missing; attempt ${attemptId}`
      }
    }
    // The run is ours. The level is recorded, not enforced: M1 replays the recorded argv exactly as
    // it was recorded and says so here, so the ledger never implies a permission decision that was
    // not taken (`enforced: false`). Deciding the level belongs to M2's permission UI, where the user
    // states it; until then nothing in recovery may add or remove a permission flag.
    // Written before the spawn so the replay stays visible even if the spawn fails: "this came back
    // at the level it was recorded with" is a fact about the recovery, not about one attempt.
    store.appendEvent({
      runId,
      kind: 'recovery',
      payload: JSON.stringify({
        reason: 'permission-replayed',
        level: permissionLevelForArgv(action.argv),
        enforced: false,
        attemptId
      }),
      at: Date.now()
    })
  } catch (error) {
    return {
      runId,
      ok: false,
      detail: `ledger-unreadable: ${errorMessage(error)}; attempt ${attemptId}`
    }
  }

  const first = await trySpawn(spawn, action.argv, action.cwd, action.env, action.worktreeId)
  if (first.ok) {
    return recordSuccess(store, action, attemptId, {
      argv: action.argv,
      kind: action.kind,
      fallback: false,
      ptyId: first.ptyId,
      note: ''
    })
  }

  // A session that refuses to resume can still start fresh in the same cwd. Try that once before
  // handing the run to a person.
  if (action.kind === 'resume') {
    const restart = withoutResumeArgv(action.argv)
    if (restart !== null) {
      const second = await trySpawn(spawn, restart.argv, action.cwd, action.env, action.worktreeId)
      if (second.ok) {
        return recordSuccess(store, action, attemptId, {
          argv: restart.argv,
          kind: 'restart',
          fallback: true,
          ptyId: second.ptyId,
          note: `resume failed (${first.error}); `
        })
      }
      return failToHuman(store, action, attemptId, {
        reason: 'resume-failed',
        error: first.error,
        restartError: second.error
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
    kind: 'resume' | 'restart'
    fallback: boolean
    ptyId: string
    note: string
  }
): RecoveryOutcome {
  const { env } = action
  const unverified = Object.keys(env).length === 0
  // The run is live again under a session we may not have named; say so rather than imply parity.
  const detail = `${spawned.note}${spawned.kind}: spawned ${spawned.argv.join(' ')} in ${
    action.cwd
  }; ${spawned.ptyId === '' ? 'pty-unnamed; ' : ''}attempt ${attemptId}${
    action.worktreeId === '' ? '; workspace-unbound' : ''
  }`
  try {
    // One write: the run is running again under this session, and the event keeps what was spawned.
    store.reattachRun(action.runId, spawned.ptyId, attemptId, {
      kind: spawned.kind,
      argv: spawned.argv,
      cwd: action.cwd,
      env,
      fallback: spawned.fallback,
      accountContext: unverified ? 'unverified' : 'env-replayed',
      workspace: action.worktreeId
    })
    emitStewardChanged('run')
  } catch (error) {
    // The process is live, but the ledger still says `recovering` with a dead session recorded —
    // the exact shape the next boot would read as "mine to recover" and open a second one. Close
    // it for a person instead of reporting success: a visible run is worth more than a silent
    // duplicate.
    const cause = `reattach-failed: ${errorMessage(error)}`
    return {
      runId: action.runId,
      ok: false,
      detail: `${detail}; ${cause}${markNeedsHuman(
        store,
        action.runId,
        cause,
        attemptId,
        'reattach-failed'
      )}`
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
    emitStewardChanged('run')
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
  cwd: string,
  env: Record<string, string>,
  worktreeId: string
): Promise<{ ok: true; ptyId: string } | { ok: false; error: string }> {
  try {
    const created = await spawn(argv, cwd, env, worktreeId)
    if (typeof created !== 'string') {
      // Null means nothing was started; an unnamed session is still a started one (empty string).
      return { ok: false, error: 'spawn returned null' }
    }
    return { ok: true, ptyId: created }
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
    emitStewardChanged('run')
    return ''
  } catch (error) {
    return `; ledger-not-marked:${errorMessage(error)}`
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

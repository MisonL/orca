import {
  readTerminalSpawnDeferral,
  TERMINAL_SPAWN_REFUSED_MESSAGE,
  type SpawnDeferralReason
} from '../../../shared/host-spawn-admission'
import { TERMINAL_HOST_CAP_HINT } from '../../../shared/terminal/pty/lifecycle/terminal-spawn-error-copy'
import { emitStewardChanged } from '../ledger/change-notifier'
import { getLedger } from '../ledger/ledger-singleton'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import {
  buildStewardCreateOptions,
  permissionModeFor,
  permissionEffectiveFromArgv,
  type DispatchPermission,
  type DispatchPermissionEffect,
  type DispatchTaskInput,
  type StewardCreateOptions
} from './dispatch-plan'

/**
 * The dispatch flow: record the run, start it, attach what the host answered, and keep the ledger and
 * the process in agreement at every step (design §2.2). What a dispatch asks the host to start — argv,
 * prompt, permission, recipe — lives in `dispatch-plan.ts`, because that is the half recovery has to
 * agree with.
 */

// The dispatch half of the plan's surface: one entry point for the router, the builders included.
export {
  buildStewardAgentArgv,
  buildStewardCreateOptions,
  permissionEffectiveFromArgv,
  stewardReportPath,
  VERIFY_COMMAND
} from './dispatch-plan'
export type {
  DispatchAcceptance,
  DispatchPermission,
  DispatchPermissionEffect,
  DispatchTaskInput,
  StewardCreateOptions,
  StewardCreatePlan
} from './dispatch-plan'

export type DispatchPermissionFacts = {
  requested: DispatchPermission
  effective: DispatchPermissionEffect
  /** Always false: this is what the argv says, not a boundary anyone enforces. */
  enforced: false
}

/**
 * `wait` is in the union because the host has a paced admission decision of that name; it is not
 * produced here, because the gate blocks inside the create rather than answering with it.
 */
export type DispatchDeferral = SpawnDeferralReason | 'wait'

export type DispatchResult =
  | { ok: true; runId: string; ptyId: string; permission: DispatchPermissionFacts }
  | { deferred: DispatchDeferral; retryAt: number | null }
  | { refused: 'host_pressure' | 'unmapped_permission' }
  /**
   * The run was recorded and nothing started: the create failed for a reason the gate did not
   * classify. Not a contract extension for its own sake: the ledger already holds a `failed` run,
   * and reporting this as a deferral or a refusal would state a fact about the host that is not true.
   * That run's card is the one escalation (`launch-failed`); the router must not add a second.
   */
  | { failed: 'spawn' }

/**
 * What a dispatch needs from the desktop runtime: one terminal in a workspace, and the ability to
 * take one back. A structural subset of Orca's runtime, so the dispatcher can be exercised without
 * one and the two calls whose effects the ledger depends on are named explicitly.
 */
export type StewardDispatchRuntime = {
  createTerminal(selector: string, opts: StewardCreateOptions): Promise<StewardCreatedTerminal>
  /** Close a terminal by handle; used when a launch cannot be claimed by the run it was for. */
  closeTerminal(handle: string): Promise<unknown>
}

export type StewardCreatedTerminal = { handle: string; ptyId?: string | null }

/** Everything a dispatch needs beyond the task itself. */
export type DispatchArguments = DispatchTaskInput & {
  runtime: StewardDispatchRuntime
  /** The ledger to record in; defaults to the booted singleton. */
  store?: LedgerStore
}

/**
 * Turn one task into one run: record it, then start it, then attach the pty the host answered with
 * (design §2.2, in that order). Nothing spawns before the run is in the ledger, and nothing the ledger
 * does not hold is left running.
 */
export async function dispatchTask(args: DispatchArguments): Promise<DispatchResult> {
  if (permissionModeFor(args.permission) === null) {
    // Refused before anything is written: a `full` request must not become a launch at some other
    // level, and the caller has to ask a person before one is made at all.
    return { refused: 'unmapped_permission' }
  }
  const store = args.store ?? getLedger()
  if (!store) {
    throw new Error(
      'steward dispatch needs a booted ledger: nothing would record the run it starts'
    )
  }
  // Step 2, in one transaction and before anything can start: the task, the run in `launching`, the
  // attempt count and a `started` event naming the decision. The recipe that only exists once the run
  // id does is left to the takeover — see `beginAttemptRun`'s sentinel.
  const { runId } = store.beginAttemptRun({
    decisionId: args.decisionId,
    taskId: args.taskId,
    projectId: args.projectId,
    goal: args.goal,
    acceptance: args.acceptance,
    agent: args.agent,
    cwd: args.cwd,
    worktreeId: args.worktreeId,
    attemptOf: args.attemptOf ?? null
  })
  emitStewardChanged('run')
  const options = buildStewardCreateOptions(args, runId)
  const permission: DispatchPermissionFacts = {
    requested: args.permission,
    effective: permissionEffectiveFromArgv(options.argv),
    enforced: false
  }
  let created: StewardCreatedTerminal
  try {
    // Steps 1 and 3 are the same call: the host's admission gate sits at the fork, and it only paces
    // a create that declares what this one is for.
    created = await args.runtime.createTerminal(`id:${args.worktreeId}`, options)
  } catch (error) {
    return settleFailedLaunch(store, args, runId, error, permission)
  }
  const ptyId = created.ptyId ?? ''
  if (ptyId === '') {
    // The create named no session. If the spawn commit still claimed the run, that claim is the pty;
    // otherwise nothing can ever attach this terminal, so it is closed rather than left running
    // untracked, and the run keeps `launching` for boot to judge (design §2.2 崩溃可见性).
    const started = startedRun(store, runId)
    if (started === null) {
      await closeUnnamedTerminal(store, args, runId, created)
    }
    return { ok: true, runId, ptyId: started?.ptyId ?? ptyId, permission }
  }
  if (store.attachLaunchPty(runId, ptyId)) {
    emitStewardChanged('run')
    return { ok: true, runId, ptyId, permission }
  }
  // The write-back missed. Normally that means the spawn commit's takeover already claimed this run
  // with this same pty; anything else means the run is no longer the one this dispatch started.
  const current = store.getRun(runId)
  if (!(current?.state === 'running' && current.ptyId === ptyId)) {
    await abandonUnclaimableLaunch(store, args, runId, created, current)
  }
  return { ok: true, runId, ptyId, permission }
}

/**
 * The run a spawn commit must have claimed to prove its process started: it names a pty, or the commit
 * already moved it to `running`. `launching` with no pty proves nothing — that is the shape of an
 * attempt whose process may or may not exist.
 */
function startedRun(store: LedgerStore, runId: string): StewardRunSummary | null {
  const run = store.getRun(runId)
  return run !== null && (run.state === 'running' || run.ptyId !== '') ? run : null
}

/**
 * The create failed. Whether anything started is the ledger's question and not the error's: the spawn
 * commit writes the pty and the recipe before the create returns, so a run that shows either was
 * started whatever the error says. A gate deferral/refusal is therefore only believed for a run that
 * still looks unstarted — believing it otherwise would end a live run, tell the router to forget a
 * session that exists, and leave the process with nothing that recovers it.
 */
function settleFailedLaunch(
  store: LedgerStore,
  args: DispatchArguments,
  runId: string,
  error: unknown,
  permission: DispatchPermissionFacts
): DispatchResult {
  const started = startedRun(store, runId)
  if (started !== null) {
    noteRunTrouble(
      store,
      args,
      runId,
      'the terminal create reported an error after the process started; the run is kept as it is',
      error
    )
    return { ok: true, runId, ptyId: started.ptyId, permission }
  }
  const run = store.getRun(runId)
  const withheld = readTerminalSpawnDeferral(error)
  if (withheld !== null) {
    endUnstartedRun(store, run, { reason: 'admission-deferred', deferred: withheld })
    // Silent by design: a queued dispatch is not a pending decision and does not reach a badge.
    store.appendProjectEventOnce({
      projectId: args.projectId,
      kind: 'admission-deferred',
      dedupeKey: `admission:${runId}`,
      payload: JSON.stringify({ deferred: withheld, retryAt: null }),
      runId,
      taskId: args.taskId
    })
    return { deferred: withheld, retryAt: null }
  }
  const refused = isHostRefusal(error)
  endUnstartedRun(store, run, {
    reason: refused ? 'host-refused' : 'spawn-failed',
    detail: errorMessage(error)
  })
  // One card per run, and this is it: "a launch failed before it could become a run". The router's
  // `router-error` for the same run would be the second card for one question.
  store.appendProjectEventOnce({
    projectId: args.projectId,
    kind: 'launch-failed',
    dedupeKey: `launch-failed:${runId}`,
    payload: JSON.stringify({ reason: refused ? 'host-refused' : 'spawn-failed' }),
    runId,
    taskId: args.taskId
  })
  emitStewardChanged('project', args.projectId)
  return refused ? { refused: 'host_pressure' } : { failed: 'spawn' }
}

/** Both refusals the host uses; the cap lands here only for a caller that did not declare its intent. */
function isHostRefusal(error: unknown): boolean {
  const message = errorMessage(error)
  return message === TERMINAL_SPAWN_REFUSED_MESSAGE || message === TERMINAL_HOST_CAP_HINT
}

/**
 * Close a run that has no process behind it. `failed` because the ledger's terminal states only
 * describe runs something started: leaving it `launching` would make boot try to recover a run whose
 * process never existed, and `needs-human` would ask a person about nothing.
 *
 * A run whose fate someone already decided is left alone: this dispatch does not rewrite it.
 */
function endUnstartedRun(
  store: LedgerStore,
  run: StewardRunSummary | null,
  detail: Record<string, unknown>
): void {
  if (run === null || run.state !== 'launching') {
    return
  }
  const at = Date.now()
  store.finishRun(run.id, 'failed', at, { kind: 'failed', payload: JSON.stringify(detail), at })
  emitStewardChanged('run')
}

/**
 * A create that named no session leaves a terminal nothing can attach, recover or close through the
 * ledger later, so it is closed here. The run keeps `launching` (see `dispatchTask`).
 */
async function closeUnnamedTerminal(
  store: LedgerStore,
  args: DispatchArguments,
  runId: string,
  created: StewardCreatedTerminal
): Promise<void> {
  try {
    await args.runtime.closeTerminal(created.handle)
  } catch (error) {
    noteRunTrouble(
      store,
      args,
      runId,
      `the terminal ${created.handle} named no session and could not be closed`,
      error
    )
    return
  }
  noteRunTrouble(
    store,
    args,
    runId,
    `closed the terminal ${created.handle}: the create named no session for it`
  )
}

/**
 * The process started for a run that is no longer ours to attach — someone stopped it while it was
 * starting. Neither the run nor the terminal may be kept: rewriting the run would undo that person's
 * answer, and the terminal is a session nothing in the ledger names.
 *
 * The run's own state is the card (a stopped run is `needs-human`, which asks for an answer). A second
 * visible event here would ask the same person the same question twice.
 */
async function abandonUnclaimableLaunch(
  store: LedgerStore,
  args: DispatchArguments,
  runId: string,
  created: StewardCreatedTerminal,
  current: StewardRunSummary | null
): Promise<void> {
  const fate =
    current === null
      ? 'the run could not be read back'
      : `the run became ${current.state} before the launch could be attached`
  try {
    await args.runtime.closeTerminal(created.handle)
  } catch (error) {
    noteRunTrouble(
      store,
      args,
      runId,
      `${fate}; the terminal ${created.handle} could not be closed`,
      error
    )
    return
  }
  noteRunTrouble(store, args, runId, `${fate}; closed the terminal ${created.handle}`)
}

/**
 * A run-level trace with no card of its own. The ledger's `note` kind is the only honest place for
 * "the ledger and the process disagreed for a moment": every card kind means a person is owed an
 * answer, and none of them describes a launch that is running as recorded.
 */
function noteRunTrouble(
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

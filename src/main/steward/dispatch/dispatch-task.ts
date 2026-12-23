import {
  readTerminalSpawnDeferral,
  TERMINAL_SPAWN_REFUSED_MESSAGE,
  type SpawnDeferralReason
} from '../../../shared/host-spawn-admission'
import { TERMINAL_HOST_CAP_HINT } from '../../../shared/terminal/pty/lifecycle/terminal-spawn-error-copy'
import type { RuntimePtyStopVerdict } from '../../runtime/pty-stop-without-pane'
import { emitStewardChanged } from '../ledger/change-notifier'
import { getLedger } from '../ledger/ledger-singleton'
import { BudgetRefusedError, OriginClaimTakenError } from '../ledger/store-router-dispatch'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import {
  endUnstartedRun,
  ensureRunOwnsACard,
  errorMessage,
  noteRunTrouble,
  releaseUnclaimed,
  runFate,
  type LaunchPlan
} from './dispatch-failure'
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
  /**
   * The run is `running` and its terminal is the one the ledger holds. Nothing weaker is reported as
   * ok: a launch that started but whose run was stopped, retired or replaced on the way is `failed`.
   */
  | { ok: true; runId: string; ptyId: string; permission: DispatchPermissionFacts }
  | { deferred: DispatchDeferral; retryAt: number | null }
  | { refused: 'host_pressure' | 'unmapped_permission' }
  /**
   * The day's budget had no room. Nothing was written — the claim rolled back with the run — so this
   * is an answer, not a failure: no card is owed and the run the attempt would have replaced keeps
   * its own ending.
   */
  | { refused: 'budget'; budget: { scope: 'project' | 'global'; spentUsd: number; capUsd: number } }
  /**
   * Another task claimed the external object this dispatch was for (M4 §5.1). Nothing was written —
   * the claim and the run rolled back together — so this is an answer, not a failure: the event
   * merged into the task that holds the object, and no card is owed.
   */
  | { merged: true; originKey: string }
  /**
   * Nothing this dispatch started is left claimed: the run is ended and already carries exactly one
   * escalation (its own `failed` card is `launch-failed` — or the card an earlier write made: a
   * stopped run's `needs-human`, or a takeover's `router-error`). The router records the decision and
   * must not add a second card for the same run.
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
  /**
   * The handle the host will give the next terminal it starts. Asked for before the create, because a
   * create that fails before naming its terminal still leaves one that only this name can close.
   */
  createPreAllocatedTerminalHandle(): string
  /**
   * The handle a pane's terminal reports now, or null when it reports none. Optional because the
   * dispatch never reads it: only the router's stop looks a run's terminal up, so a double built for
   * a dispatch test need not answer — the router refuses to start without it instead of guessing.
   */
  getTerminalHandleForPaneKey?(paneKey: string): string | null
  /**
   * Stop the PTY named when no pane points at it any more, answering what that proved (M5 §4.9).
   * Optional for the same reason as the lookup, and read only by the stop channel: a host that cannot
   * answer leaves the run unstoppable, and the channel reports that refusal rather than inventing a
   * stop that would let a replacement start beside a live worker.
   */
  stopPtyById?(ptyId: string, deadlineMs: number): Promise<RuntimePtyStopVerdict | null>
}

export type StewardCreatedTerminal = { handle: string; ptyId?: string | null }

/**
 * One attempt's terminal, before anyone has claimed it: every failure path after the create needs the
 * same four pieces to close it, end its run and say why.
 */
type UnclaimedLaunch = {
  store: LedgerStore
  args: DispatchArguments
  /** One attempt's run and the name its terminal was allocated: what a card and a close both need. */
  plan: LaunchPlan
}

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
  // id does is left to the takeover — see `beginAttemptRun`'s sentinel. The day's budget is claimed
  // in the same transaction (M4 §9): a refused claim rolls the run back, so a dispatch that cannot
  // afford itself leaves nothing in the ledger.
  let runId: string
  try {
    ;({ runId } = store.beginAttemptRun({
      decisionId: args.decisionId,
      taskId: args.taskId,
      projectId: args.projectId,
      goal: args.goal,
      acceptance: args.acceptance,
      agent: args.agent,
      cwd: args.cwd,
      worktreeId: args.worktreeId,
      attemptOf: args.attemptOf ?? null,
      // Recorded before anything spawns, so the run's change set has a base even if HEAD moves later.
      baseSha: args.baseSha ?? null,
      ...(args.budget === undefined ? {} : { budget: args.budget }),
      ...(args.originKey === undefined ? {} : { originKey: args.originKey }),
      ...(args.taskSource === undefined ? {} : { taskSource: args.taskSource })
    }))
  } catch (error) {
    if (error instanceof BudgetRefusedError) {
      // Not a failure: nothing ran, nothing was written, and the router records an answer that names
      // the cap it met instead of an escalation.
      return {
        refused: 'budget',
        budget: { scope: error.scope, spentUsd: error.spentUsd, capUsd: error.capUsd }
      }
    }
    if (error instanceof OriginClaimTakenError) {
      // Same shape as the budget refusal: nothing was written, so the router records the merge
      // instead of an escalation. The event joined the task that holds the object (§5.1).
      return { merged: true, originKey: error.originKey }
    }
    throw error
  }
  emitStewardChanged('run')
  const options = buildStewardCreateOptions({
    ...args,
    runId,
    preAllocatedHandle: args.runtime.createPreAllocatedTerminalHandle()
  })
  const launch: UnclaimedLaunch = {
    store,
    args,
    plan: { store, args, runId, handle: options.preAllocatedHandle }
  }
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
    return settleFailedLaunch(launch, error, permission)
  }
  const ptyId = created.ptyId ?? ''
  if (ptyId === '') {
    // The takeover can have claimed the run under the host's own handle, so an empty answer is not a
    // launch of nothing.
    const run = store.getRun(runId)
    if (run?.state === 'running' && run.ptyId !== '') {
      // The spawn commit claimed the run; the create just did not hand the pty back.
      return { ok: true, runId, ptyId: run.ptyId, permission }
    }
    // Its own ending is the card when someone already ended it; otherwise this is the card.
    await releaseUnclaimed(store, launch.plan, run, null)
    return { failed: 'spawn' }
  }
  if (store.attachLaunchPty(runId, ptyId)) {
    emitStewardChanged('run')
    return { ok: true, runId, ptyId, permission }
  }
  // The write-back missed. Normally that means the spawn commit's takeover already claimed this run
  // with this same pty; anything else means the run is no longer the one this dispatch started.
  const current = store.getRun(runId)
  if (claimedAsRunning(current, ptyId)) {
    return { ok: true, runId, ptyId, permission }
  }
  await releaseUnclaimed(store, launch.plan, current, null)
  return { failed: 'spawn' }
}

/** The only shape a dispatch may report as ok: the run is `running` on the pty the host answered with. */
function claimedAsRunning(run: StewardRunSummary | null, ptyId: string): boolean {
  return run?.state === 'running' && run.ptyId === ptyId
}

/**
 * The create failed. Whether anything started is the ledger's question and not the error's: the spawn
 * commit writes the pty and the recipe before the create returns, so a run that shows either was
 * started whatever the error says. A gate deferral/refusal is therefore only believed for a run that
 * still looks unstarted — believing it otherwise would end a live run, tell the router to forget a
 * session that exists, and leave the process with nothing that recovers it.
 *
 * A run whose fate someone already decided owns its card already (a stopped run is `needs-human`; a
 * retired one has its `router-error`), so nothing visible is written for it here: one run, one card.
 * The terminal is closed here either way — the stop path never closes one by run, since it matches on
 * a pty the run has already been written past.
 */
async function settleFailedLaunch(
  launch: UnclaimedLaunch,
  error: unknown,
  permission: DispatchPermissionFacts
): Promise<DispatchResult> {
  const { store, args, runId } = launch.plan
  const run = store.getRun(runId)
  if (run !== null && (run.state === 'running' || run.ptyId !== '')) {
    if (run.state === 'running') {
      noteRunTrouble(
        store,
        args,
        runId,
        'the terminal create reported an error after the process started; the run is kept as it is',
        error
      )
      return { ok: true, runId, ptyId: run.ptyId, permission }
    }
    // Started, but ended while the create was failing: its own ending is the card it gets.
    await releaseUnclaimed(store, launch.plan, run, error)
    return { failed: 'spawn' }
  }
  if (run === null || run.state !== 'launching') {
    // The ending is already a fact this dispatch must not rewrite; what may be missing is its card.
    if (ensureRunOwnsACard(launch.plan, run)) {
      noteRunTrouble(
        store,
        args,
        runId,
        `${runFate(run)}; its launch-failed card was written by this dispatch`,
        error
      )
    } else {
      noteRunTrouble(store, args, runId, `${runFate(run)}; no launch card was written`, error)
    }
    return { failed: 'spawn' }
  }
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
  await releaseUnclaimed(store, launch.plan, run, error, refused ? 'host-refused' : 'spawn-failed')
  return refused ? { refused: 'host_pressure' } : { failed: 'spawn' }
}

/** Both refusals the host uses; the cap lands here only for a caller that did not declare its intent. */
function isHostRefusal(error: unknown): boolean {
  const message = errorMessage(error)
  return message === TERMINAL_SPAWN_REFUSED_MESSAGE || message === TERMINAL_HOST_CAP_HINT
}

// The failure vocabulary keeps its old surface: every caller of this module still finds it here.
export {
  endUnstartedRun,
  ensureRunOwnsACard,
  errorMessage,
  noteRunTrouble,
  releaseUnclaimed,
  runFate,
  type LaunchPlan
} from './dispatch-failure'

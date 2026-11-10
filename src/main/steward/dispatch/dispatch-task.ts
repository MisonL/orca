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
  /**
   * The run is `running` and its terminal is the one the ledger holds. Nothing weaker is reported as
   * ok: a launch that started but whose run was stopped, retired or replaced on the way is `failed`.
   */
  | { ok: true; runId: string; ptyId: string; permission: DispatchPermissionFacts }
  | { deferred: DispatchDeferral; retryAt: number | null }
  | { refused: 'host_pressure' | 'unmapped_permission' }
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
}

export type StewardCreatedTerminal = { handle: string; ptyId?: string | null }

/**
 * One attempt's terminal, before anyone has claimed it: every failure path after the create needs the
 * same four pieces to close it, end its run and say why.
 */
type UnclaimedLaunch = {
  store: LedgerStore
  args: DispatchArguments
  runId: string
  handle: string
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
  const options = buildStewardCreateOptions({
    ...args,
    runId,
    preAllocatedHandle: args.runtime.createPreAllocatedTerminalHandle()
  })
  const launch: UnclaimedLaunch = { store, args, runId, handle: options.preAllocatedHandle }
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
    await releaseUnclaimed(store, launch, run, null)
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
  await releaseUnclaimed(store, launch, current, null)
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
  const { store, args, runId } = launch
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
    await releaseUnclaimed(store, launch, run, error)
    return { failed: 'spawn' }
  }
  if (run === null || run.state !== 'launching') {
    // A finished/archived run already records its outcome and a stopped one is its own card.
    noteRunTrouble(store, args, runId, `${runFate(run)}; no launch card was written for it`, error)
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
  await releaseUnclaimed(store, launch, run, error, refused ? 'host-refused' : 'spawn-failed')
  return refused ? { refused: 'host_pressure' } : { failed: 'spawn' }
}

/** Why this dispatch may not write a card for a run: the state says it, or nothing could be read. */
function runFate(run: StewardRunSummary | null): string {
  return run === null
    ? 'the run could not be read back'
    : `the run became ${run.state} instead of staying launching`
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
 * The terminal this attempt started, closed. A create can fail before naming a session — or leave the
 * run unclaimable — and closing by the caller's own handle is the only name that still works.
 */
async function closeTerminal({ runtime }: DispatchArguments, handle: string): Promise<boolean> {
  try {
    await runtime.closeTerminal(handle)
  } catch {
    return false
  }
  return true
}

/** Shortcut for `closeTerminal(launch.args, launch.handle)`. */
function closeTerminalFor(launch: UnclaimedLaunch): Promise<boolean> {
  return closeTerminal(launch.args, launch.handle)
}

/**
 * Close a terminal nothing has claimed and end its run — one card for one launch. A run someone ended
 * meanwhile keeps its own ending as the card; a run still launching gets a `launch-failed`
 * (`unclaimed-launch`). When the close itself fails the terminal may still be running, so the run is
 * kept `needs-human` instead: `failed` would claim an ending nobody observed.
 */
async function releaseUnclaimed(
  store: LedgerStore,
  launch: UnclaimedLaunch,
  current: StewardRunSummary | null,
  cause: unknown,
  reason = 'unclaimed-launch'
): Promise<void> {
  if (!(await closeTerminalFor(launch))) {
    if (current?.state === 'launching') {
      keepUnreleased(store, launch, errorMessage(cause))
    } else {
      noteRunTrouble(
        store,
        launch.args,
        launch.runId,
        `${runFate(current)}; the terminal ${launch.handle} could not be closed`,
        cause
      )
    }
    return
  }
  if (current?.state === 'launching') {
    endUnstartedRun(store, current, {
      reason,
      handle: launch.handle,
      ...(cause === null ? {} : { detail: errorMessage(cause) })
    })
    // One card per run, and this is it: "a launch failed before it could become a run". The router's
    // `router-error` for the same run would be the second card for one question.
    writeLaunchFailedCard(launch, reason)
    return
  }
  noteRunTrouble(
    store,
    launch.args,
    launch.runId,
    `${runFate(current)}; closed the terminal ${launch.handle}`,
    cause
  )
}

/** The launch could not be closed, so its ending is unproven: a person decides, with the reason recorded. */
function keepUnreleased(store: LedgerStore, launch: UnclaimedLaunch, cause: string): void {
  store.finishRun(launch.runId, 'needs-human', Date.now(), {
    kind: 'failed',
    payload: JSON.stringify({ reason: 'launch-unreleased', handle: launch.handle, cause }),
    at: Date.now()
  })
  emitStewardChanged('run')
  noteRunTrouble(
    store,
    launch.args,
    launch.runId,
    `the launch could not be released: the terminal ${launch.handle} could not be closed`,
    cause
  )
}

/** The one visible card a launch failure writes; `launch-failed` is a pending project event kind. */
function writeLaunchFailedCard(launch: UnclaimedLaunch, reason: string): void {
  const { args, runId } = launch
  launch.store.appendProjectEventOnce({
    projectId: args.projectId,
    kind: 'launch-failed',
    dedupeKey: `launch-failed:${runId}`,
    payload: JSON.stringify({ reason }),
    runId,
    taskId: args.taskId
  })
  emitStewardChanged('project', args.projectId)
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

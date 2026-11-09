import { join } from 'node:path'
import type { SleepingAgentLaunchConfig } from '../../../shared/agent-session/lifecycle/agent-session-resume'
import {
  buildShellCommandFromArgv,
  quoteStartupArg,
  resolveStartupShell,
  type AgentStartupShell
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import {
  readTerminalSpawnDeferral,
  TERMINAL_SPAWN_REFUSED_MESSAGE,
  type SpawnDeferralReason,
  type SpawnIntent
} from '../../../shared/host-spawn-admission'
import { TERMINAL_HOST_CAP_HINT } from '../../../shared/terminal/pty/lifecycle/terminal-spawn-error-copy'
import type { RuntimeTerminalPresentation } from '../../../shared/runtime-terminal-contracts'
import { emitStewardChanged } from '../ledger/change-notifier'
import { getLedger } from '../ledger/ledger-singleton'
import { STEWARD_RUN_ENV, STEWARD_TASK_ENV } from '../ledger/record-launch'
import type { LedgerStore } from '../ledger/store'

export type DispatchPermission = 'standard' | 'restricted'

/** What the dispatched task is judged against; the same object the ledger keeps as `acceptanceJson`. */
export type DispatchAcceptance = { criteria: string[]; readonly: boolean }

/** One task becoming one run, with everything the ledger needs to record before anything spawns. */
export type DispatchTaskInput = {
  projectId: string
  taskId: string
  goal: string
  acceptance: DispatchAcceptance
  agent: 'claude'
  permission: DispatchPermission
  worktreeId: string
  cwd: string
  /** The rejected run this attempt replaces. */
  attemptOf?: string
  decisionId: number
}

/** What the argv actually asked for, read back from it rather than assumed (design §2.2 step 5). */
export type DispatchPermissionEffect = 'default' | 'acceptEdits' | 'full-access' | 'unknown'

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
   * classify. Not a contract extension for its own sake — the ledger already holds a `failed` run
   * and a `launch-failed` event, and reporting this as a deferral or a refusal would state a fact
   * about the host that is not true.
   */
  | { failed: 'spawn' }

/**
 * What a dispatch needs from the desktop runtime: one terminal in a workspace, and the ability to
 * take one back. A structural subset of Orca's runtime, so the dispatcher can be exercised without
 * one and the two calls whose effects the ledger depends on are named explicitly.
 */
export type StewardDispatchRuntime = {
  createTerminal(selector: string, opts: StewardCreateOptions): Promise<StewardCreatedTerminal>
  /** Close a terminal by handle; only used when a launch cannot be claimed by the run it was for. */
  closeTerminal(handle: string): Promise<unknown>
}

export type StewardCreatedTerminal = { handle: string; ptyId?: string | null }

/**
 * The complete option set one dispatch hands `createTerminal` (design §2.2 step 3, §0 #19).
 *
 * `command` and `env` are both required: the top-level `command` is what the host spawns, and the
 * top-level `env` is what the process receives. `launchAgent`/`launchConfig` are what makes the spawn
 * commit recognize this as a fresh claude launch and produce a launch record (§0 #11); without one the
 * takeover never runs and the dispatched run keeps `ptyId=''` for ever.
 *
 * Deliberately no `agentArgs`: the host reads that option as a Settings override for the agent's
 * arguments, one string, while the ledger's `agentArgs` is the shell-quoted token string. The token
 * vector travels as `argv` (which no create option means) and is spelled out in `StewardCreatePlan`.
 */
export type StewardCreateOptions = {
  cwd: string
  env: Record<string, string>
  command: string
  launchAgent: 'claude'
  spawnIntent: Extract<SpawnIntent, 'automation'>
  launchConfig: Required<Pick<SleepingAgentLaunchConfig, 'agentCommand' | 'agentArgs' | 'agentEnv'>>
  /** The raw token vector the command was built from; the command tokenizes back to it. */
  argv: string[]
  presentation: Extract<RuntimeTerminalPresentation, 'background'>
}

/** The create options plus the token vector they were built from: one build, two readers. */
export type StewardCreatePlan = StewardCreateOptions & {
  /** `argv` without the binary: the token form of `launchConfig.agentArgs`. */
  agentArgs: string[]
}

/** Everything a dispatch needs beyond the task itself. */
export type DispatchArguments = DispatchTaskInput & {
  runtime: StewardDispatchRuntime
  /** The ledger to record in; defaults to the booted singleton. */
  store?: LedgerStore
}

/** The binary every dispatched run starts. Recorded as the recipe's command line, flags and all. */
const STEWARD_AGENT_COMMAND = 'claude'

const PERMISSION_MODE_FLAG = '--permission-mode'
const FULL_ACCESS_FLAG = '--dangerously-skip-permissions'

/** The one CLI form the evidence chain trusts: an acceptance command run through the ledger. */
export const VERIFY_COMMAND = 'orca steward verify -- <cmd>'

/**
 * The flag each level a dispatch may request maps to. `full` is absent on purpose: a project at full
 * access is not dispatched automatically (design §2.2), and refusing it is the only mapping that does
 * not silently downgrade a run the user asked for.
 */
const PERMISSION_MODE_BY_LEVEL: Record<DispatchPermission, string> = {
  restricted: 'default',
  standard: 'acceptEdits'
}

function permissionModeFor(permission: DispatchPermission): string | null {
  const mode = PERMISSION_MODE_BY_LEVEL[permission]
  return typeof mode === 'string' ? mode : null
}

/** The permission the real argv asks for, including the bypass flag the mapping never emits. */
export function permissionEffectiveFromArgv(argv: readonly string[]): DispatchPermissionEffect {
  if (argv.includes(FULL_ACCESS_FLAG)) {
    return 'full-access'
  }
  const index = argv.indexOf(PERMISSION_MODE_FLAG)
  const mode = index === -1 ? undefined : argv[index + 1]
  return mode === 'default' || mode === 'acceptEdits' ? mode : 'unknown'
}

/** Where a run's report goes: one file per run, so two attempts can never overwrite each other. */
export function stewardReportPath(cwd: string, runId: string): string {
  return join(cwd, '.orca', 'steward', 'reports', `${runId}.json`)
}

/**
 * What the worker is asked to do. It carries the goal and the criteria verbatim, names the one way an
 * acceptance command may be run, and names the report path — the two facts the evidence chain reads
 * back (design §2.3). Nothing here is a temporary path, so the recipe stays replayable.
 */
function stewardPrompt(input: DispatchTaskInput, runId: string): string {
  const criteria = input.acceptance.criteria.map((criterion, index) => `${index + 1}. ${criterion}`)
  return [
    `目标：${input.goal}`,
    `验收标准（逐条都要满足）：\n${criteria.join('\n')}`,
    input.acceptance.readonly
      ? '这是只读任务：不要求改动文件，但每条验收标准仍然要有命令证据。'
      : '每条验收标准都要有命令证据；只改文档或注释不算产出。',
    `验收命令必须用 \`${VERIFY_COMMAND}\` 执行 —— 绕过它直接跑命令，这次产出会被判为未验证。`,
    `结束时把报告写到 ${stewardReportPath(input.cwd, runId)}，内容为 ` +
      '{"runId","summary","commands":[{"command","exitCode"}],"risks"}；' +
      `runId 必须是 ${runId}，commands 里的每条命令要和实际执行的原串一致。`
  ].join('\n\n')
}

/**
 * The arguments a dispatched claude starts with: the permission flag first, then the task prompt as
 * one token. Returned as tokens, not as a string — the string form is what the ledger keeps, and the
 * two must not be confused (§0 #34).
 */
export function buildStewardAgentArgv(input: DispatchTaskInput, runId: string): string[] {
  const mode = permissionModeFor(input.permission)
  if (mode === null) {
    throw new Error(
      `steward dispatch cannot map permission ${String(input.permission)} to claude arguments`
    )
  }
  return [PERMISSION_MODE_FLAG, mode, stewardPrompt(input, runId)]
}

/** The recipe's string form: each token quoted for this host's shell, so `splitAgentArgs` restores it. */
function serializeAgentArgs(agentArgs: readonly string[], shell: AgentStartupShell): string {
  return agentArgs.map((token) => quoteStartupArg(token, shell)).join(' ')
}

/**
 * One option set for the create, built once so the ledger and the process cannot disagree: the same
 * `env` object is what the process receives and what the launch record keeps.
 */
export function buildStewardCreateOptions(
  input: DispatchTaskInput,
  runId: string
): StewardCreatePlan {
  const shell = resolveStartupShell(process.platform)
  const agentArgs = buildStewardAgentArgv(input, runId)
  const argv = [STEWARD_AGENT_COMMAND, ...agentArgs]
  const env = { [STEWARD_RUN_ENV]: runId, [STEWARD_TASK_ENV]: input.taskId }
  const command = buildShellCommandFromArgv(argv, shell)
  return {
    cwd: input.cwd,
    env,
    command,
    launchAgent: STEWARD_AGENT_COMMAND,
    spawnIntent: 'automation',
    // The whole command line, as the ledger records it for every launch: recovery replays argv from
    // this and falls back to `agentArgs` only when it is empty (see plan-recovery).
    launchConfig: {
      agentCommand: command,
      agentArgs: serializeAgentArgs(agentArgs, shell),
      agentEnv: env
    },
    argv,
    agentArgs,
    presentation: 'background'
  }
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
  let created: StewardCreatedTerminal
  try {
    // Steps 1 and 3 are the same call: the host's admission gate sits at the fork, and it only paces
    // a create that declares what this one is for.
    created = await args.runtime.createTerminal(`id:${args.worktreeId}`, options)
  } catch (error) {
    return settleLaunchThatNeverStarted(store, args, runId, error)
  }
  const ptyId = created.ptyId ?? ''
  const permission: DispatchPermissionFacts = {
    requested: args.permission,
    effective: permissionEffectiveFromArgv(options.argv),
    enforced: false
  }
  if (ptyId === '') {
    // A create that names no session attaches nothing, so the run keeps `launching` for boot to
    // judge (design §2.2 崩溃可见性). Claiming `running` here would state a fact nobody observed.
    return { ok: true, runId, ptyId, permission }
  }
  if (store.attachLaunchPty(runId, ptyId)) {
    emitStewardChanged('run')
    return { ok: true, runId, ptyId, permission }
  }
  // The write-back missed. Normally that means the spawn commit's takeover already claimed this run
  // with this same pty; anything else means the run is no longer the one this dispatch started.
  const current = store.getRun(runId)
  if (!(current?.state === 'running' && current.ptyId === ptyId)) {
    await abandonUnclaimableLaunch(store, args, runId, created)
  }
  return { ok: true, runId, ptyId, permission }
}

/**
 * The create was refused, deferred or failed: no process started, so the run must not stay in flight.
 * The attempt is recorded as ended (with the reason the host gave) and the outcome is classified,
 * because the router decides what to do next from that answer and not from the run row.
 */
function settleLaunchThatNeverStarted(
  store: LedgerStore,
  args: DispatchArguments,
  runId: string,
  error: unknown
): DispatchResult {
  const withheld = readTerminalSpawnDeferral(error)
  if (withheld !== null) {
    endUnstartedRun(store, runId, { reason: 'admission-deferred', deferred: withheld })
    // Silent by design: a queued dispatch is not a pending decision and does not reach a badge.
    store.appendProjectEventOnce({
      projectId: args.projectId,
      kind: 'admission-deferred',
      dedupeKey: `admission:${runId}`,
      payload: JSON.stringify({ deferred: withheld }),
      runId,
      taskId: args.taskId
    })
    return { deferred: withheld, retryAt: null }
  }
  const refused = isHostRefusal(error)
  endUnstartedRun(store, runId, {
    reason: refused ? 'host-refused' : 'spawn-failed',
    detail: errorMessage(error)
  })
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
 */
function endUnstartedRun(store: LedgerStore, runId: string, detail: Record<string, unknown>): void {
  const at = Date.now()
  store.finishRun(runId, 'failed', at, { kind: 'failed', payload: JSON.stringify(detail), at })
  emitStewardChanged('run')
}

/**
 * The process started for a run that is no longer waiting for one — someone stopped it while it was
 * starting. Neither the run nor the terminal may be kept: rewriting the run to `running` would undo a
 * person's stop, and leaving the terminal alone would leave a session nothing in the ledger names.
 */
async function abandonUnclaimableLaunch(
  store: LedgerStore,
  args: DispatchArguments,
  runId: string,
  created: StewardCreatedTerminal
): Promise<void> {
  try {
    await args.runtime.closeTerminal(created.handle)
  } catch (error) {
    console.error(`[steward] the terminal started for run ${runId} could not be closed:`, error)
  }
  store.appendProjectEventOnce({
    projectId: args.projectId,
    kind: 'router-error',
    dedupeKey: `failure:${runId}`,
    payload: JSON.stringify({ reason: 'launch-superseded' }),
    runId,
    taskId: args.taskId
  })
  emitStewardChanged('project', args.projectId)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

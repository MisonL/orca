import { join } from 'node:path'
import {
  buildShellCommandFromArgv,
  quoteStartupArg,
  resolveStartupShell,
  type AgentStartupShell
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import type { SleepingAgentLaunchConfig } from '../../../shared/agent-session/lifecycle/agent-session-resume'
import type { SpawnIntent } from '../../../shared/host-spawn-admission'
import type { RuntimeTerminalPresentation } from '../../../shared/runtime-terminal-contracts'
import type { ReserveBudgetInput } from '../ledger/store-router-dispatch'
import { STEWARD_RUN_ENV, STEWARD_TASK_ENV } from '../ledger/record-launch'

/**
 * What one dispatch asks the host to start, and nothing about how the ledger is written: the argv, the
 * prompt it carries, the permission it maps to, and the recipe the create options are built from. The
 * dispatch flow lives in `dispatch-task.ts`; this file is the part that has to agree with recovery.
 */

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
  /** `git rev-parse HEAD` in `cwd` at dispatch: the base the run's change set is judged against. */
  baseSha?: string | null
  decisionId: number
  /**
   * The day's budget this attempt is claimed against (M4 §9). Omitted means no budget is configured
   * and nothing is reserved; present means the claim is decided in the same transaction as the run.
   */
  budget?: ReserveBudgetInput
  /**
   * The external object this attempt works on (M4 §5.1). Omitted for a message or a tick; present,
   * the origin claim is taken in the same transaction as the run, and losing it means another task
   * already owns the object.
   */
  originKey?: string
  /**
   * Why this task exists (M5 §4.2): `'look-around'` marks a look, omitted everything else. Written
   * onto the task row at creation; a retry inherits it from the row, never from here.
   */
  taskSource?: string
}

/** What the argv actually asked for, read back from it rather than assumed (design §2.2 step 5). */
export type DispatchPermissionEffect = 'default' | 'acceptEdits' | 'full-access' | 'unknown'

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
  /** Named by the caller, so a create that names nothing back can still be closed and matched. */
  preAllocatedHandle: string
}

/** The create options plus the token vector they were built from: one build, two readers. */
export type StewardCreatePlan = StewardCreateOptions & {
  /** `argv` without the binary: the token form of `launchConfig.agentArgs`. */
  agentArgs: string[]
}

/** The binary every dispatched run starts. Recorded as the recipe's command line, flags and all. */
const STEWARD_AGENT_COMMAND = 'claude'

const PERMISSION_MODE_FLAG = '--permission-mode'
const SETTINGS_FLAG = '--settings'
const PRINT_MODE_FLAG = '-p'
const FULL_ACCESS_FLAG = '--dangerously-skip-permissions'

/**
 * The settings every dispatch carries on its own launch line (M5 §4.3): an unattended run has
 * nobody to answer the permission gate, and its contract requires exactly three operations — the two
 * ledger CLIs and the report write. Allow-only: no deny, no ask; everything else stays behind the
 * permission mode. `orca steward verify` runs whatever command tail it is given by design, so this
 * is an operational line for unattended runs, not a sandbox (spec §4.3: the CLI layer guards
 * against mistakes, not adversaries).
 *
 * The report rule comes in both forms because they are not interchangeable: a relative pattern does
 * not match an absolute write path (probed on 2.1.335), and the prompt names the report in absolute
 * form while an agent may echo it either way.
 */
function stewardDispatchSettings(cwd: string): string {
  const reports = join(cwd, '.orca', 'steward', 'reports')
  // `//` marks the path absolute; the path itself carries no leading slash (`//Users/...` form).
  const absolute = reports.split('\\').join('/').replace(/^\//, '')
  return JSON.stringify({
    permissions: {
      allow: [
        'Bash(orca steward verify:*)',
        'Bash(orca steward suggest:*)',
        'Edit(.orca/steward/reports/**)',
        `Edit(//${absolute}/**)`
      ]
    }
  })
}

/**
 * The wrapper a dispatched run types in front of every acceptance command. The ledger records the
 * command behind it, so the two forms name one fact — the evidence side reconciles them (see
 * `commandsMatch`), and the prompt says which one a report must quote.
 */
export const VERIFY_WRAPPER = 'orca steward verify --'

/** The one CLI form the evidence chain trusts: an acceptance command run through the ledger. */
export const VERIFY_COMMAND = `${VERIFY_WRAPPER} <cmd>`

/**
 * The flag each level a dispatch may request maps to. `full` is absent on purpose: a project at full
 * access is not dispatched automatically (design §2.2), and refusing it is the only mapping that does
 * not silently downgrade a run the user asked for.
 */
const PERMISSION_MODE_BY_LEVEL: Record<DispatchPermission, string> = {
  restricted: 'default',
  standard: 'acceptEdits'
}

/** The `--permission-mode` value a level maps to, or null when the level has no legitimate mapping. */
export function permissionModeFor(permission: DispatchPermission): string | null {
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
    `结束时把报告写到 ${stewardReportPath(input.cwd, runId)}。报告是一个 JSON 对象：` +
      '{"runId":"…","summary":"…","commands":[{"command":"…","exitCode":0}],"risks":"…"}；' +
      `runId 必须是 ${runId}；summary 和 risks 都写成一段字符串（risks 不要用数组）；` +
      `commands 里的 command 只写你交给 \`${VERIFY_COMMAND}\` 的那条命令本身，不带 \`${VERIFY_WRAPPER}\` 前缀——` +
      '账本记录的就是去掉前缀后的那一条，带前缀会判为没有记录。' +
      '写完报告就结束：报告落盘后不要再运行任何命令，直接结束本次任务。'
  ].join('\n\n')
}

/**
 * The arguments a dispatched claude starts with: the permission flag first, then the run's own
 * settings allowlist, then `--print` — one-shot, so the session ends by itself when the work does;
 * an interactive TUI answers the prompt and then waits for the next one, which on a real host left
 * every finished run to be reaped by the watchdog as a failure (measured 2026-12-11). The task
 * prompt stays the last token. In print mode an un-allowlisted tool is a fail-closed denial the
 * agent can read and adapt to — there is nobody to answer a dialog anyway. Returned as tokens, not
 * as a string — the string form is what the ledger keeps, and the two must not be confused (§0 #34).
 */
export function buildStewardAgentArgv(input: DispatchTaskInput, runId: string): string[] {
  const mode = permissionModeFor(input.permission)
  if (mode === null) {
    throw new Error(
      `steward dispatch cannot map permission ${String(input.permission)} to claude arguments`
    )
  }
  return [
    PERMISSION_MODE_FLAG,
    mode,
    SETTINGS_FLAG,
    stewardDispatchSettings(input.cwd),
    PRINT_MODE_FLAG,
    stewardPrompt(input, runId)
  ]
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
  input: DispatchTaskInput & { runId: string; preAllocatedHandle: string }
): StewardCreatePlan {
  const shell = resolveStartupShell(process.platform)
  const agentArgs = buildStewardAgentArgv(input, input.runId)
  const argv = [STEWARD_AGENT_COMMAND, ...agentArgs]
  const env = { [STEWARD_RUN_ENV]: input.runId, [STEWARD_TASK_ENV]: input.taskId }
  // The terminal hosts the agent inside a persistent interactive shell; on a real host the shell
  // returned to its prompt the moment the agent exited and the pty outlived the run until the
  // watchdog (measured 2026-12-11). `; exit` ends the shell with the agent, so the pty closes and
  // the run settles on its own exit. The token recipe stays untouched — recovery still replays argv.
  const command = `${buildShellCommandFromArgv(argv, shell)} ; exit`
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
    presentation: 'background',
    preAllocatedHandle: input.preAllocatedHandle
  }
}

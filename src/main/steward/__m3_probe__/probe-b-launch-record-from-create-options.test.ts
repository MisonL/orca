/**
 * M3 rev5 探针 B：Task 4 规定的 createTerminal 选项集，能否让真实的 `launchRecordFor` 产出 launchRecord。
 *
 * spec §0 第 19 条声称：只给 `launchAgent`/`launchConfig`、不给顶层 `command` 与 `env`，会得到
 * 「空终端 + 没有 launchRecord + ORCA_STEWARD_RUN 进不了进程环境」。本探针不启动任何进程，
 * 只按计划 Task 4 的选项形状调用 launchRecordFor，验证门本身。
 *
 * 不 mock 生产代码：import 的都是真函数。
 */
import { describe, expect, it } from 'vitest'
import {
  buildShellCommandFromArgv,
  resolveStartupShell,
  tokenizeStartupCommand
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import { noCodexResumeLaunch } from '../../ipc/pty/host-env/codex-resume'
import { resolvePtySpawnHostEnv } from '../../ipc/pty/spawn-host-env'
import { launchRecordFor } from '../ledger/record-launch'

const WORKTREE_ID = 'repo-1::/tmp/w1'
const RUN_ID = 'run-m3-b'
const TASK_ID = 'task-m3-b'
const CWD = '/tmp/w1'

/** 计划 Task 4：restricted → --permission-mode default。 */
const AGENT_ARGS = "--permission-mode default 'do the thing'"

function stewardEnv(): Record<string, string> {
  return {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/probe',
    ORCA_STEWARD_RUN: RUN_ID,
    ORCA_STEWARD_TASK: TASK_ID
  }
}

/**
 * 计划 Task 4 的 buildStewardCreateOptions 产物形状。command 用与 M1 恢复同一个构造器，
 * 保证首次启动与恢复重放的 argv 一致。
 */
function stewardCreateOptions(overrides: { withCommand?: boolean } = {}) {
  const argv = ['claude', '--permission-mode', 'default', 'do the thing']
  const env = stewardEnv()
  const command = buildShellCommandFromArgv(argv, resolveStartupShell(process.platform))
  return {
    presentation: 'background' as const,
    spawnIntent: 'automation' as const,
    cwd: CWD,
    env,
    ...(overrides.withCommand === false ? {} : { command }),
    launchAgent: 'claude' as const,
    launchConfig: {
      agentCommand: 'claude',
      agentArgs: AGENT_ARGS,
      agentEnv: env
    }
  }
}

describe('探针 B：launchRecordFor 与 Task 4 的 createTerminal 选项集', () => {
  it('正例：command + env + launchAgent + launchConfig + automation 意图 → 非 null 且 ORCA_STEWARD_RUN 可回读', () => {
    const opts = stewardCreateOptions()
    const record = launchRecordFor({
      worktreeId: WORKTREE_ID,
      launchConfig: opts.launchConfig,
      agent: opts.launchAgent,
      launchCommand: opts.command,
      spawnIntent: opts.spawnIntent
    })

    expect(record).not.toBeNull()
    expect(record?.agentEnv.ORCA_STEWARD_RUN).toBe(RUN_ID)
    expect(record?.agentEnv.ORCA_STEWARD_TASK).toBe(TASK_ID)
    expect(record?.agentCommand).toBe('claude')
    expect(record?.agentArgs).toBe(AGENT_ARGS)
    // 命令与 M1 恢复用的是同一个构造器（desktop-recovery-spawn.ts 也是它），它不是「cli 原样拼接」：
    // 每个 token 都被逐段引号包裹（posix 下 `'claude' '--permission-mode' 'default' ...`）。
    // 因此这里断言的是「能被同一个 shell 方言解析回原 argv」，而不是某个朴素正则。
    const shell = resolveStartupShell(process.platform)
    // The positive case always carries `command`; an absent one fails `tokenized.ok` below, never passes.
    const tokenized = tokenizeStartupCommand(opts.command ?? '', shell)
    expect(tokenized.ok).toBe(true)
    expect(tokenized.ok && tokenized.tokens).toEqual([
      'claude',
      '--permission-mode',
      'default',
      'do the thing'
    ])
  })

  it('负例（spec §0 第 19 条）：只给 launchAgent/launchConfig、不给顶层 command → launchRecordFor 返回 null', () => {
    const opts = stewardCreateOptions({ withCommand: false })
    expect('command' in opts).toBe(false)

    const record = launchRecordFor({
      worktreeId: WORKTREE_ID,
      launchConfig: opts.launchConfig,
      agent: opts.launchAgent,
      launchCommand: undefined,
      spawnIntent: opts.spawnIntent
    })
    expect(record).toBeNull()
  })

  it('负例：只给 command 与 launchAgent、不给 launchConfig → 也返回 null（门要求两者都在）', () => {
    const opts = stewardCreateOptions()
    const record = launchRecordFor({
      worktreeId: WORKTREE_ID,
      launchConfig: undefined,
      agent: opts.launchAgent,
      launchCommand: opts.command,
      spawnIntent: opts.spawnIntent
    })
    expect(record).toBeNull()
  })

  it('负例：automation 派发必须不被当成 restore（否则接管分支永不执行）', () => {
    const opts = stewardCreateOptions()
    const asRestore = launchRecordFor({
      worktreeId: WORKTREE_ID,
      launchConfig: opts.launchConfig,
      agent: opts.launchAgent,
      launchCommand: opts.command,
      spawnIntent: 'automatic-restore'
    })
    expect(asRestore).toBeNull()

    const asAutomation = launchRecordFor({
      worktreeId: WORKTREE_ID,
      launchConfig: opts.launchConfig,
      agent: opts.launchAgent,
      launchCommand: opts.command,
      spawnIntent: 'automation'
    })
    expect(asAutomation).not.toBeNull()
  })
})

/**
 * launchCommand 在 runtime 路径里的来源，逐行核对（只读源码，不修改）：
 *   terminal-create.ts:46        launchOpts = resolveAgentTerminalCreateOptions(workspace, opts)
 *   runtime-agent-terminal-startup.ts:63-68  callerSuppliedLaunch 为真（有 env/launchConfig/launchAgent）
 *                                → plannedAgent = null → launch = opts（command 原样保留）
 *   spawn-preflight.ts:147-168   hostEnv = await resolvePtySpawnHostEnv({ command: args.command, ... })
 *   spawn-preflight.ts:176       ctx.launchCommand = hostEnv.launchCommand   ← 唯一的赋值行
 *   spawn-host-env.ts:133        noCodexResumeLaunch(args.preAdopted ? undefined : args.command)
 *   spawn-host-env.ts:137/188    launchCommand = codexResumeLaunch.command → hostEnv.launchCommand
 * 也就是说：runtime 不会自己推导 launchCommand，它等于 createTerminal 的顶层 command；
 * command 缺省时整条链路一路 undefined，launchRecordFor 的门因此不通过。
 *
 * 下面直接调用真正做这件事的 resolvePtySpawnHostEnv（claude 不走 codex 恢复，非 daemon 分支
 * 在建好 hostEnv 后就返回，不需要 PTY、不启动进程）。
 */
describe('探针 B：runtime 路径上 launchCommand 的真实来源', () => {
  function hostEnvFor(command: string | undefined) {
    return resolvePtySpawnHostEnv({
      launchAgent: 'claude',
      command,
      resumeProviderSession: undefined,
      env: stewardEnv(),
      cwd: CWD,
      shellOverride: undefined,
      expectedWslDistro: null,
      codexSelectionTarget: { runtime: 'host' },
      preAdopted: false,
      isDaemonHostSpawn: false,
      sessionId: undefined,
      callerNamedSession: false,
      mintedSessionId: false,
      resumeOnSelectedAccount: false,
      emptySessionIdSkipsHostEnv: false,
      requestedAgentTeamsPath: undefined,
      provider: {} as never,
      deps: {
        prepareCodexResumeHome: () => null,
        resolveCodexResumeLaunch: async (c: string | undefined) => noCodexResumeLaunch(c),
        noCodexResumeLaunch,
        reconcileSharedRuntimeResumeHome: async () => '',
        stripSequencedStartupResumeArgv: <T>(env: T) => env,
        getSelectedCodexHomePath: () => null
      } as never
    })
  }

  it('顶层 command 存在 → hostEnv.launchCommand 等于它', async () => {
    const opts = stewardCreateOptions()
    const hostEnv = await hostEnvFor(opts.command)
    expect(hostEnv.launchCommand).toBe(opts.command)
  })

  it('顶层 command 缺省 → hostEnv.launchCommand 也是 undefined（launchRecordFor 的门因此不通过）', async () => {
    const hostEnv = await hostEnvFor(undefined)
    expect(hostEnv.launchCommand).toBeUndefined()
  })
})

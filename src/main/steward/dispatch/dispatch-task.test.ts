/**
 * Task 4：派发。身份标记（env + argv）→ 准入 → 记账 → 启动 → 接管 → 写回，以及三个崩溃窗口。
 *
 * 这里不启动任何进程：`fakeRuntime` 代替桌面 runtime，但它**不**代替 host 的责任 ——
 * 接管走的是真的 `recordSpawnedAgentLaunch`（和 spawn commit 同一个入口），账本也是真的。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  quoteStartupArg,
  resolveStartupShell,
  tokenizeStartupCommand
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import {
  TERMINAL_SPAWN_DEFERRED_PREFIX,
  TERMINAL_SPAWN_REFUSED_MESSAGE
} from '../../../shared/host-spawn-admission'
import { launchRecordFor, recordSpawnedAgentLaunch } from '../ledger/record-launch'
import { setLedger } from '../ledger/ledger-singleton'
import { openLedger, type LedgerStore } from '../ledger/store'
import { splitAgentArgs } from '../recovery/plan-recovery'
import {
  buildStewardAgentArgv,
  buildStewardCreateOptions,
  dispatchTask,
  permissionEffectiveFromArgv,
  type DispatchTaskInput,
  type StewardCreateOptions
} from './dispatch-task'

const SHELL = resolveStartupShell(process.platform)
/** 账本里的 agentArgs 是 shell 引号串；入参 = buildStewardAgentArgv 的返回，不含 'claude' 本身。 */
const serializeAgentArgs = (agentArgv: string[]) =>
  agentArgv.map((t) => quoteStartupArg(t, SHELL)).join(' ')

const base: Omit<DispatchTaskInput, 'permission'> = {
  projectId: 'p1',
  taskId: 't1',
  goal: '把登录页的重定向修好',
  acceptance: { criteria: ['pnpm test 通过', '不再出现 open redirect'], readonly: false },
  agent: 'claude',
  worktreeId: 'w1',
  cwd: '/w',
  decisionId: 7
}

const RUN_ID = 'run-fixture'
const input = (over: Partial<DispatchTaskInput> = {}): DispatchTaskInput => ({
  ...base,
  permission: 'standard',
  ...over
})

// ---- 账本夹具：每个用例一本新账；store 默认进单例（dispatchTask 不传 store 时走它）----

const temporaryDirectories: string[] = []
const openStores: LedgerStore[] = []

function track(store: LedgerStore): LedgerStore {
  openStores.push(store)
  return store
}

function makeStore(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-dispatch-'))
  temporaryDirectories.push(directory)
  const store = track(openLedger(join(directory, 'ledger.db')))
  setLedger(store)
  return store
}

/** 三个崩溃窗口共用同一个磁盘账本：先写后 close，再用新连接读 = 进程重启后的账本。 */
const makeStoreOnFile = (path: string) => {
  const store = track(openLedger(path))
  // The spawn commit records through the booted singleton, exactly as in production.
  setLedger(store)
  return store
}
const reopen = (path: string) => track(openLedger(path))

let filePath = ''

beforeEach(() => {
  const directory = mkdtempSync(join(tmpdir(), 'steward-w-'))
  temporaryDirectories.push(directory)
  filePath = join(directory, 'ledger.db')
})

afterEach(() => {
  vi.restoreAllMocks()
  setLedger(null)
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // Already closed by the case itself; nothing to release.
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

/** 轮询到副作用落库；只在「Promise 永不 resolve」的窗口里用。 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('waitFor: the condition never became true')
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type FakeRuntimeOptions = {
  /** 在 createTerminal 被调用的那一刻回调：用来断言「记账早于终端」。 */
  onCall?: () => void
  ptyId?: string
  /** spawn commit 跑了并接管了这次派发（真实入口 recordSpawnedAgentLaunch）。 */
  takeover?: boolean
  /** 进程起来了，但 spawn commit 从未发生（窗口 2）。 */
  skipTakeover?: boolean
  /** createTerminal 没有把 ptyId 带回来。 */
  loseReturn?: boolean
  defer?: 'wait' | 'paused' | 'live_cap' | 'deadline' | 'pressure'
  refuse?: boolean
  throws?: boolean
  /** spawn commit 跑完（接管已落库），但 createTerminal 永不 resolve（窗口 3）。 */
  crashAfterCommit?: boolean
}

/**
 * 桌面 runtime 的替身。它负责两件事：按准入结果拒/延/回，和在 `takeover` 时**照 host 的样子**
 * 调用 spawn commit 的记账入口 —— 参数就是 runtime 真正看到的选项。
 */
function fakeRuntime(options: FakeRuntimeOptions = {}) {
  const createTerminal = vi.fn(
    async (
      selector: string,
      opts: StewardCreateOptions
    ): Promise<{ handle: string; ptyId?: string }> => {
      options.onCall?.()
      if (options.throws) {
        throw new Error('spawn failed: shell exited')
      }
      if (options.defer) {
        throw new Error(`${TERMINAL_SPAWN_DEFERRED_PREFIX}${options.defer}`)
      }
      if (options.refuse) {
        throw new Error(TERMINAL_SPAWN_REFUSED_MESSAGE)
      }
      if (options.takeover || options.crashAfterCommit) {
        recordSpawnedAgentLaunch({
          worktreeId: selector.replace(/^id:/, ''),
          cwd: opts.cwd,
          launchCommand: opts.command,
          agentCommand: opts.launchConfig.agentCommand ?? '',
          agentArgs: opts.launchConfig.agentArgs,
          agentEnv: opts.launchConfig.agentEnv,
          environmentId: opts.cwd,
          ptyId: options.ptyId ?? ''
        })
      }
      if (options.crashAfterCommit) {
        // The create never comes back: from here on only the ledger knows what happened.
        return await new Promise<never>(() => {})
      }
      if (options.loseReturn) {
        return { handle: 'h1' }
      }
      return { handle: 'h1', ptyId: options.ptyId ?? '' }
    }
  )
  return { createTerminal, closeTerminal: vi.fn(async () => ({ kind: 'closed' as const })) }
}

const lastCreateCall = (runtime: ReturnType<typeof fakeRuntime>) => {
  const call = runtime.createTerminal.mock.calls.at(-1)
  if (!call) {
    throw new Error('createTerminal was never called')
  }
  return call as [string, StewardCreateOptions]
}

describe('dispatchTask: 先记账再启动', () => {
  it('records a launching run before the terminal exists', async () => {
    const s = makeStore()
    await dispatchTask({
      ...base,
      permission: 'standard',
      runtime: fakeRuntime({
        onCall: () => expect(s.listOpenRuns().map((r) => r.state)).toEqual(['launching'])
      })
    })
  })

  it('leaves the begin sentinel in launchCommand until the takeover overwrites it', async () => {
    // 未被接管 → 哨兵仍在（记账写的是 `steward-begin:<runId>`，不是任何真实命令）
    const s = makeStore()
    await dispatchTask({
      ...base,
      permission: 'standard',
      store: s,
      runtime: fakeRuntime({ skipTakeover: true })
    })
    const [run] = s.listRuns()
    expect(run.launchCommand).toBe(`steward-begin:${run.id}`)
    // 接管已落库 → 真实命令覆盖了哨兵
    const s2 = makeStore()
    await dispatchTask({
      ...base,
      permission: 'standard',
      store: s2,
      runtime: fakeRuntime({ takeover: true })
    })
    expect(s2.listRuns()[0].launchCommand).not.toMatch(/^steward-begin:/)
  })

  it('writes the ptyId back when createTerminal returns', async () => {
    const s = makeStore()
    const r = await dispatchTask({
      ...base,
      permission: 'standard',
      runtime: fakeRuntime({ ptyId: 'p9' })
    })
    expect('ok' in r && s.getRun(r.runId)?.ptyId).toBe('p9')
  })

  it('leaves the terminal alone when the takeover already attached this very pty', async () => {
    const s = makeStore()
    const runtime = fakeRuntime({ takeover: true, ptyId: 'p9' })

    const r = await dispatchTask({ ...base, permission: 'standard', runtime })

    // 写回必然 0 行（接管已把 pty 与 running 一起写了）。那不是冲突：同一个 run、同一个 pty。
    expect('ok' in r && r.ok).toBe(true)
    expect(runtime.closeTerminal).not.toHaveBeenCalled()
    expect(s.listProjectEvents('p1')).toHaveLength(0)
    expect(s.getRun(s.listRuns()[0].id)).toMatchObject({ state: 'running', ptyId: 'p9' })
  })

  it('reads the effective permission back from the real argv', () => {
    expect(permissionEffectiveFromArgv(['claude', '--permission-mode', 'default', 'x'])).toBe(
      'default'
    )
    expect(permissionEffectiveFromArgv(['claude', '--permission-mode', 'acceptEdits'])).toBe(
      'acceptEdits'
    )
    expect(permissionEffectiveFromArgv(['claude', '--dangerously-skip-permissions'])).toBe(
      'full-access'
    )
    expect(permissionEffectiveFromArgv(['claude'])).toBe('unknown')
  })

  it('passes both the launch recipe and the real process command/env', async () => {
    const s = makeStore()
    const runtime = fakeRuntime({})
    await dispatchTask({ ...base, permission: 'restricted', runtime })
    const [selector, opts] = lastCreateCall(runtime)
    expect(selector).toBe(`id:${base.worktreeId}`)
    expect(opts).toMatchObject({
      presentation: 'background',
      spawnIntent: 'automation',
      launchAgent: 'claude'
    })
    const parsed = tokenizeStartupCommand(opts.command, SHELL)
    expect(parsed.ok).toBe(true)
    expect(parsed.ok && parsed.tokens).toEqual(opts.argv)
    // 进程要拿到的标记就是账本里那条 run 的 id（不是别的、也不是空）
    expect(opts.env.ORCA_STEWARD_RUN).toBe(s.listRuns()[0].id)
    expect(opts.env.ORCA_STEWARD_TASK).toBe(base.taskId)
    expect(opts.launchConfig.agentEnv.ORCA_STEWARD_RUN).toBe(opts.env.ORCA_STEWARD_RUN)
    // `--permission-mode default` 是 restricted 的真实参数，账本的 argv 里必须看得见
    expect(permissionEffectiveFromArgv(opts.argv)).toBe('default')
  })

  it('produces a launch record the real launchRecordFor accepts', () => {
    const opts = buildStewardCreateOptions(input({ permission: 'standard' }), RUN_ID)
    const record = launchRecordFor({
      worktreeId: base.worktreeId,
      launchConfig: opts.launchConfig,
      agent: opts.launchAgent,
      launchCommand: opts.command,
      spawnIntent: opts.spawnIntent
    })
    expect(record).not.toBeNull()
    expect(record?.agentEnv.ORCA_STEWARD_RUN).toBe(RUN_ID)
    // 账本字符串能还原出原始 token 数组
    const back = splitAgentArgs(record!.agentArgs)
    expect(back.ok && back.tokens).toEqual(opts.agentArgs)
  })

  it('agentArgs round-trips through splitAgentArgs with a quote-bearing prompt', () => {
    const argv = buildStewardAgentArgv(
      { ...base, permission: 'standard', goal: "don't run $(id)\nline2" },
      RUN_ID
    )
    const parsed = splitAgentArgs(serializeAgentArgs(argv))
    expect(parsed.ok).toBe(true)
    // --permission-mode 必须在第一位，往返不丢 token
    expect(parsed.ok && parsed.tokens).toEqual(argv)
  })
})

describe('dispatchTask: 准入', () => {
  it('maps a deferred admission to deferred and creates no run', async () => {
    const s = makeStore()
    const r = await dispatchTask({
      ...base,
      permission: 'standard',
      store: s,
      runtime: fakeRuntime({ defer: 'live_cap' })
    })
    expect(r).toEqual({ deferred: 'live_cap', retryAt: null })
    expect(s.listOpenRuns()).toHaveLength(0)
  })

  it('maps host pressure refusal to refused', async () => {
    makeStore()
    expect(
      await dispatchTask({
        ...base,
        permission: 'standard',
        runtime: fakeRuntime({ refuse: true })
      })
    ).toEqual({ refused: 'host_pressure' })
  })

  it('refuses an unmapped permission instead of falling back', async () => {
    const runtime = fakeRuntime({})
    expect(await dispatchTask({ ...base, permission: 'full' as never, runtime })).toEqual({
      refused: 'unmapped_permission'
    })
    // 没有落到默认档：一次都没有启动
    expect(runtime.createTerminal).not.toHaveBeenCalled()
  })

  it('marks the run failed with launch-failed when createTerminal throws', async () => {
    const s = makeStore()
    const r = await dispatchTask({
      ...base,
      permission: 'standard',
      store: s,
      runtime: fakeRuntime({ throws: true })
    })
    expect(s.listOpenRuns()).toHaveLength(0)
    expect(s.listProjectEvents('p1').map((e) => e.kind)).toContain('launch-failed')
    // 不是 host 的准入结论：既不是 defer 也不是 pressure，如实报「没起来」
    expect(r).toEqual({ failed: 'spawn' })
    // 那次尝试的 run 留在账本里，写明它从未启动过
    expect(s.listRuns()[0]).toMatchObject({ state: 'failed', ptyId: '' })
    expect(s.listEvents(s.listRuns()[0].id).map((e) => e.kind)).toContain('failed')
  })

  it('closes the run a refused dispatch recorded, so nothing waits to be recovered', async () => {
    const s = makeStore()
    await dispatchTask({
      ...base,
      permission: 'standard',
      store: s,
      runtime: fakeRuntime({ refuse: true })
    })
    expect(s.listOpenRuns()).toHaveLength(0)
    expect(s.listProjectEvents('p1').map((e) => e.kind)).toContain('launch-failed')
  })

  it('closes the terminal it started when the run was stopped while launching', async () => {
    const s = makeStore()
    const runtime = fakeRuntime({ ptyId: 'p7' })
    const createTerminal = runtime.createTerminal
    // 派发期间有人点了「停止」：run 在 createTerminal 还没回来时就落了终态
    runtime.createTerminal = vi.fn(async (...call: Parameters<typeof createTerminal>) => {
      const created = await createTerminal(...call)
      s.finishRun(s.listRuns()[0].id, 'needs-human', Date.now())
      return created
    })

    const r = await dispatchTask({ ...base, permission: 'standard', store: s, runtime })

    // 不把状态改回 running（那是人按下的停止），也不留一个无人记账的会话
    expect(s.getRun(s.listRuns()[0].id)).toMatchObject({ state: 'needs-human', ptyId: '' })
    expect(runtime.closeTerminal).toHaveBeenCalledWith('h1')
    expect(s.listProjectEvents('p1').map((e) => e.kind)).toContain('router-error')
    expect('ok' in r && r.ptyId).toBe('p7')
  })
})

describe('recordSpawnedAgentLaunch: 接管分支', () => {
  it('claims the launch by env marker and never creates a manual-session run', () => {
    const s = makeStore()
    const { runId } = s.beginAttemptRun({
      decisionId: 1,
      taskId: base.taskId,
      projectId: base.projectId,
      goal: base.goal,
      acceptance: base.acceptance,
      cwd: base.cwd,
      worktreeId: base.worktreeId,
      attemptOf: null
    })
    recordSpawnedAgentLaunch({
      worktreeId: 'w1',
      cwd: '/w',
      launchCommand: 'claude',
      agentCommand: 'claude',
      agentArgs: '',
      agentEnv: { ORCA_STEWARD_RUN: runId },
      environmentId: '/w',
      ptyId: 'p1'
    })
    expect(s.listRuns()).toHaveLength(1)
    expect(s.getRun(runId)).toMatchObject({ taskId: base.taskId, ptyId: 'p1', state: 'running' })
    expect(s.findTaskByGoal('project:w1', '手动会话')).toBeNull()
  })

  it('records a user-spawned claude normally when no steward marker is present', () => {
    const s = makeStore()
    recordSpawnedAgentLaunch({
      worktreeId: 'w1',
      cwd: '/w',
      launchCommand: 'claude',
      agentCommand: 'claude',
      agentArgs: '',
      agentEnv: {},
      environmentId: '/w',
      ptyId: 'p9'
    })
    expect(s.listRuns()).toHaveLength(1)
    expect(s.listRuns()[0].taskId).not.toBe(base.taskId)
  })
})

describe('dispatchTask: 三个崩溃窗口', () => {
  it('window 1 — crash after the ledger write and before spawn leaves one visible launching run', () => {
    const s = makeStoreOnFile(filePath)
    s.beginAttemptRun({
      decisionId: 1,
      taskId: base.taskId,
      projectId: base.projectId,
      goal: base.goal,
      acceptance: base.acceptance,
      cwd: base.cwd,
      worktreeId: base.worktreeId,
      attemptOf: null
    })
    s.close()
    const reopened = reopen(filePath)
    expect(reopened.listOpenRuns()).toHaveLength(1)
    expect(reopened.listOpenRuns()[0]).toMatchObject({ state: 'launching', ptyId: '' })
  })

  it('window 2 — ledger written, createTerminal started, crash before the spawn commit callback leaves one launching run', async () => {
    // 假 runtime 已收到 createTerminal（真实进程已起），但 spawn commit 回调从未发生、也没有 ptyId 返回
    const s = makeStoreOnFile(filePath)
    await dispatchTask({
      ...base,
      permission: 'standard',
      store: s,
      runtime: fakeRuntime({ skipTakeover: true, loseReturn: true })
    })
    s.close()
    const reopened = reopen(filePath)
    expect(reopened.listRuns()).toHaveLength(1)
    expect(reopened.listOpenRuns()).toHaveLength(1)
    expect(reopened.listOpenRuns()[0].ptyId).toBe('')
  })

  it('window 3 — spawn commit ran but the process died before createTerminal returned the ptyId', async () => {
    // 假 runtime 触发了 spawn commit（recordSpawnedAgentLaunch 已跑，回填 ptyId/agentArgs/agentEnv），
    // 但 createTerminal 的 Promise 永不 resolve
    const s = makeStoreOnFile(filePath)
    void dispatchTask({
      ...base,
      permission: 'standard',
      store: s,
      runtime: fakeRuntime({ crashAfterCommit: true, ptyId: 'p1' })
    })
    // 等到「接管提交已落库」：beginAttemptRun 写的 launchCommand 是哨兵 'steward-begin:<runId>'，
    // 只有接管分支会用 spawn commit 的真实 launchCommand 覆盖它 —— 用它区分接管前后
    await waitFor(() => s.listRuns().some((r) => !r.launchCommand.startsWith('steward-begin:')))
    s.close()
    const reopened = reopen(filePath)
    expect(reopened.listRuns()).toHaveLength(1)
    // 与窗口 2 的区别：接管已回填 ptyId（窗口 2 没有），哨兵也已被真实命令覆盖
    expect(reopened.listOpenRuns()[0]).toMatchObject({
      state: 'running',
      ptyId: 'p1',
      launchCommand: expect.not.stringMatching(/^steward-begin:/)
    })
  })

  it('a takeover write that fails is reported and never creates a second run', async () => {
    const s = makeStoreOnFile(filePath)
    // 模拟写回 0 行（探针 C 的条件 UPDATE 未命中）
    vi.spyOn(s, 'attachLaunchPty').mockReturnValue(false)
    const result = await dispatchTask({
      ...base,
      permission: 'standard',
      store: s,
      runtime: fakeRuntime({ takeover: true, ptyId: 'p9' })
    })
    // 接管回填 ptyId；写回 0 行 → 判为已 running 同 pty，不算失败
    expect('ok' in result && result.ok).toBe(true)
    // 前提：接管本身真的落库了（哨兵被真实命令覆盖、pty 已回填）。否则「写回 0 行」会被当成
    // 已接管，什么都没写也会通过。
    const [run] = s.listRuns()
    expect(run).toMatchObject({ ptyId: 'p9', state: 'running' })
    expect(run.launchCommand).not.toMatch(/^steward-begin:/)
    s.close()
    const reopened = reopen(filePath)
    expect(reopened.listRuns()).toHaveLength(1)
    expect(reopened.listEvents(reopened.listRuns()[0].id).map((e) => e.kind)).not.toContain(
      'failed'
    )
  })

  it('a crash after the takeover keeps exactly one running run', async () => {
    const s = makeStoreOnFile(filePath)
    await dispatchTask({
      ...base,
      permission: 'standard',
      store: s,
      runtime: fakeRuntime({ takeover: true })
    })
    s.close()
    const reopened = reopen(filePath)
    expect(reopened.listRuns()).toHaveLength(1)
    expect(reopened.listOpenRuns()[0].state).toBe('running')
  })
})

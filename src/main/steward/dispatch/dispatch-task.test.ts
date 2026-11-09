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

/** 一本新账；**不进单例**。要测「宿主走 spawn commit」的用例用 `bootStore()`。 */
function makeStore(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-dispatch-'))
  temporaryDirectories.push(directory)
  return track(openLedger(join(directory, 'ledger.db')))
}

/** 同一本新账，并把它装成进程单例（`recordSpawnedAgentLaunch` 与不传 store 的派发走它）。 */
function bootStore(): LedgerStore {
  const store = makeStore()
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

/** 真实 spawn commit 永远传守护进程分配的 session id（非空），替身默认也必须是真 id。 */
const FAKE_PTY = 'pty-fake'

type FakeRuntimeOptions = {
  /** 在 createTerminal 被调用的那一刻回调：用来断言「记账早于终端」。 */
  onCall?: () => void
  ptyId?: string
  /**
   * 跳过 spawn commit（窗口 1/2 的「commit 从未发生」）。默认**一定**调它：真实链路上
   * `createTerminal('id:…')` 在 resolve 之前就完成了 commit，假 runtime 不调就成了假的回退路径。
   */
  skipTakeover?: boolean
  /** createTerminal 没有把 ptyId 带回来。 */
  loseReturn?: boolean
  defer?: 'wait' | 'paused' | 'live_cap' | 'deadline' | 'pressure'
  refuse?: boolean
  throws?: boolean
  /** spawn commit 跑完（接管已落库），但 createTerminal 永不 resolve（窗口 3）。 */
  crashAfterCommit?: boolean
  /** commit 已落库之后才抛的错（defer 类或普通错误）：进程真的起来了。 */
  throwAfterCommit?: { defer?: FakeRuntimeOptions['defer']; message?: string }
}

/**
 * 桌面 runtime 的替身。它负责两件事：按准入结果拒/延/回，和**照 host 的样子**调用 spawn commit 的
 * 记账入口 —— 参数就是 runtime 真正看到的选项。commit 默认发生，只有 `skipTakeover` 才跳过。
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
      if (!options.skipTakeover) {
        recordSpawnedAgentLaunch({
          worktreeId: selector.replace(/^id:/, ''),
          cwd: opts.cwd,
          launchCommand: opts.command,
          agentCommand: opts.launchConfig.agentCommand ?? '',
          agentArgs: opts.launchConfig.agentArgs,
          agentEnv: opts.launchConfig.agentEnv,
          environmentId: opts.cwd,
          ptyId: options.ptyId ?? FAKE_PTY
        })
      }
      if (options.throwAfterCommit) {
        const { defer, message } = options.throwAfterCommit
        throw new Error(
          defer ? `${TERMINAL_SPAWN_DEFERRED_PREFIX}${defer}` : (message ?? 'publish failed')
        )
      }
      if (options.crashAfterCommit) {
        // The create never comes back: from here on only the ledger knows what happened.
        return await new Promise<never>(() => {})
      }
      if (options.loseReturn) {
        return { handle: 'h1' }
      }
      return { handle: 'h1', ptyId: options.ptyId ?? FAKE_PTY }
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

/** 项目里的 note 文本（不可见事件）：用来断言「账本记住了这件事，但没有多一张卡」。 */
const noteTexts = (s: LedgerStore) =>
  s
    .listProjectEvents('p1')
    .filter((event) => event.kind === 'note')
    .map((event) => String((JSON.parse(event.payload) as { text?: unknown }).text ?? ''))

/** 卡片（待拍板）事件：`launch-failed` 与六类可见 kind 都算，`note` 与 `admission-deferred` 不算。 */
const cardKinds = (s: LedgerStore) =>
  s
    .listProjectEvents('p1')
    .map((event) => event.kind)
    .filter((kind) => kind !== 'note' && kind !== 'admission-deferred')

describe('dispatchTask: 先记账再启动', () => {
  it('records a launching run before the terminal exists', async () => {
    const s = bootStore()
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
    const s2 = bootStore()
    await dispatchTask({
      ...base,
      permission: 'standard',
      store: s2,
      runtime: fakeRuntime({})
    })
    expect(s2.listRuns()[0].launchCommand).not.toMatch(/^steward-begin:/)
  })

  it('writes the ptyId back when createTerminal returns', async () => {
    const s = bootStore()
    const r = await dispatchTask({
      ...base,
      permission: 'standard',
      runtime: fakeRuntime({ ptyId: 'p9' })
    })
    expect('ok' in r && s.getRun(r.runId)?.ptyId).toBe('p9')
  })

  it('closes a terminal the create never named a session for', async () => {
    const s = bootStore()
    const runtime = fakeRuntime({ skipTakeover: true, loseReturn: true })

    const r = await dispatchTask({ ...base, permission: 'standard', runtime })

    // 没有 pty 就没有任何东西能记账、恢复或关掉它：不留这个会话
    expect(runtime.closeTerminal).toHaveBeenCalledWith('h1')
    expect(r).toEqual({ failed: 'spawn' })
    // run 仍是 launching（进程是否起来无人能证），但它不再是一张卡
    expect(s.listOpenRuns()[0]).toMatchObject({ state: 'launching', ptyId: '' })
    expect(noteTexts(s)).toEqual([expect.stringContaining('named no session')])
    expect(cardKinds(s)).toHaveLength(0)
  })

  it('does not close a terminal whose run the spawn commit already claimed', async () => {
    const s = bootStore()
    // commit 已把 pty 写进 run，只是 create 自己没把 ptyId 带回来
    const runtime = fakeRuntime({ ptyId: 'p5', loseReturn: true })

    const r = await dispatchTask({ ...base, permission: 'standard', runtime })

    expect(runtime.closeTerminal).not.toHaveBeenCalled()
    expect('ok' in r && r.ptyId).toBe('p5')
    expect(s.listRuns()[0]).toMatchObject({ state: 'running', ptyId: 'p5' })
    expect(noteTexts(s)).toHaveLength(0)
  })

  it('leaves the terminal alone when the takeover already attached this very pty', async () => {
    const s = bootStore()
    const runtime = fakeRuntime({ ptyId: 'p9' })

    const r = await dispatchTask({ ...base, permission: 'standard', runtime })

    // 写回必然 0 行（接管已把 pty 与 running 一起写了）。那不是冲突：同一个 run、同一个 pty。
    expect('ok' in r && r.ok).toBe(true)
    expect(runtime.closeTerminal).not.toHaveBeenCalled()
    expect(s.listProjectEvents('p1')).toHaveLength(0)
    // 钉住「真的只有这一个 run」，且它真的被接管过（配方不再是哨兵）：否则「接管从未发生、
    // 写回直接命中」时下面几个断言同样成立 —— 那是假的绿。
    expect(s.listRuns()).toHaveLength(1)
    expect(s.listRuns()[0].launchCommand).not.toMatch(/^steward-begin:/)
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
    const s = bootStore()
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
    // 静默：排队不是待拍板，不出卡、也不写可见的 launch-failed
    expect(cardKinds(s)).toHaveLength(0)
    // 但账本里有那次排队（payload 带 retryAt），重试由它驱动
    const [deferredEvent] = s.listProjectEvents('p1')
    expect(deferredEvent.kind).toBe('admission-deferred')
    expect(JSON.parse(deferredEvent.payload)).toEqual({ deferred: 'live_cap', retryAt: null })
  })

  it('maps host pressure refusal to refused', async () => {
    bootStore()
    expect(
      await dispatchTask({
        ...base,
        permission: 'standard',
        runtime: fakeRuntime({ refuse: true })
      })
    ).toEqual({ refused: 'host_pressure' })
  })

  it('refuses an unmapped permission instead of falling back', async () => {
    bootStore()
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
    // 一个 run 只出一张卡：这一条就是它，router-error 不能再加一张
    expect(cardKinds(s)).toEqual(['launch-failed'])
    // 不是 host 的准入结论：既不是 defer 也不是 pressure，如实报「没起来」
    expect(r).toEqual({ failed: 'spawn' })
    // 那次尝试的 run 留在账本里，写明它从未启动过
    expect(s.listRuns()[0]).toMatchObject({ state: 'failed', ptyId: '' })
    expect(s.listEvents(s.listRuns()[0].id).map((e) => e.kind)).toContain('failed')
  })

  it('treats a commit-then-throw deferral as started: the run is kept, nothing is ended', async () => {
    // spawn commit 已落库（run 已接管、pty 已知）之后才抛 defer 类错误。进程真的起来了，
    // 「被延后」对这次派发是错的：结束它会留下一个活着的孤儿，账本也自相矛盾。
    const s = bootStore()
    const r = await dispatchTask({
      ...base,
      permission: 'standard',
      runtime: fakeRuntime({ ptyId: 'p1', throwAfterCommit: { defer: 'live_cap' } })
    })

    const [run] = s.listRuns()
    expect(r).toMatchObject({ ok: true, runId: run.id, ptyId: 'p1' })
    expect(run).toMatchObject({ state: 'running', ptyId: 'p1' })
    expect(s.listOpenRuns()).toHaveLength(1)
    expect(cardKinds(s)).toHaveLength(0)
    expect(s.listProjectEvents('p1').some((e) => e.kind === 'admission-deferred')).toBe(false)
    expect(s.listEvents(run.id).map((e) => e.kind)).not.toContain('failed')
    // 异常本身记下来（不可见），而不是被吞掉
    expect(noteTexts(s)).toEqual([expect.stringContaining('live_cap')])
  })

  it('treats a commit-then-throw plain error the same way', async () => {
    const s = bootStore()
    const r = await dispatchTask({
      ...base,
      permission: 'standard',
      runtime: fakeRuntime({ ptyId: 'p2', throwAfterCommit: { message: 'pane publish failed' } })
    })

    expect('ok' in r && r.ptyId).toBe('p2')
    expect(s.listRuns()[0]).toMatchObject({ state: 'running', ptyId: 'p2' })
    expect(cardKinds(s)).toHaveLength(0)
    expect(noteTexts(s)).toEqual([expect.stringContaining('pane publish failed')])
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
    expect(cardKinds(s)).toEqual(['launch-failed'])
  })

  it('writes no launch card when the run was stopped before the create failed', async () => {
    // 准入期间有人停止：create 随后抛错。needs-human 的 run 自己就是那张卡，再写 launch-failed
    // 就是同一个 run 两张卡。
    const s = bootStore()
    const runtime = fakeRuntime({ skipTakeover: true, throws: true })
    const createTerminal = runtime.createTerminal
    runtime.createTerminal = vi.fn(async (...call: Parameters<typeof createTerminal>) => {
      s.finishRun(s.listRuns()[0].id, 'needs-human', Date.now())
      return createTerminal(...call)
    })

    const r = await dispatchTask({ ...base, permission: 'standard', runtime })

    expect(r).toEqual({ failed: 'spawn' })
    expect(s.getRun(s.listRuns()[0].id)).toMatchObject({ state: 'needs-human' })
    expect(cardKinds(s)).toHaveLength(0)
    expect(noteTexts(s)).toEqual([expect.stringContaining('needs-human')])
  })

  it('writes no deferral event when the run was stopped before the create was deferred', async () => {
    // 停止 + defer：run 已经是 needs-human，排队事实对它没有意义，写 admission-deferred 就是在
    // 一个已结束的 run 上再记一笔「等重试」。
    const s = bootStore()
    const runtime = fakeRuntime({ skipTakeover: true, defer: 'live_cap' })
    const createTerminal = runtime.createTerminal
    runtime.createTerminal = vi.fn(async (...call: Parameters<typeof createTerminal>) => {
      s.finishRun(s.listRuns()[0].id, 'needs-human', Date.now())
      return createTerminal(...call)
    })

    const r = await dispatchTask({ ...base, permission: 'standard', runtime })

    expect(r).toEqual({ failed: 'spawn' })
    expect(s.getRun(s.listRuns()[0].id)).toMatchObject({ state: 'needs-human' })
    expect(s.listProjectEvents('p1').map((e) => e.kind)).toEqual(['note'])
    expect(noteTexts(s)).toEqual([expect.stringContaining('needs-human')])
  })

  it('writes no launch card when a takeover already retired the run', async () => {
    // 接管两次都失败 → retire 写了 router-error 并把 run 置 failed；随后 create 在 commit 之后抛错。
    // 同一 run 只能有一张卡：router-error 那张。
    const s = bootStore()
    vi.spyOn(s, 'takeoverLaunch').mockImplementation(() => {
      throw new Error('database is locked')
    })

    const r = await dispatchTask({
      ...base,
      permission: 'standard',
      runtime: fakeRuntime({ throwAfterCommit: { message: 'publish failed' } })
    })

    expect(r).toEqual({ failed: 'spawn' })
    expect(s.getRun(s.listRuns()[0].id)).toMatchObject({ state: 'failed' })
    expect(cardKinds(s)).toEqual(['router-error'])
    expect(noteTexts(s)).toEqual([expect.stringContaining('failed')])
  })

  it('reports failed when the process started but the run was stopped meanwhile', async () => {
    // commit 成功（进程起来）之后 create 才抛错，而 run 已被停止成 needs-human：
    // ok 要求 run 现在是 running，这里不成立。
    const s = bootStore()
    const runtime = fakeRuntime({ ptyId: 'p8', throwAfterCommit: { message: 'reveal failed' } })
    const createTerminal = runtime.createTerminal
    runtime.createTerminal = vi.fn(async (...call: Parameters<typeof createTerminal>) => {
      void createTerminal(...call).catch(() => {})
      // 让 commit 先落库，再把 run 停掉，最后让 create 以错误收场
      await Promise.resolve()
      s.finishRun(s.listRuns()[0].id, 'needs-human', Date.now())
      throw new Error('reveal failed')
    })

    const r = await dispatchTask({ ...base, permission: 'standard', runtime })

    expect(r).toEqual({ failed: 'spawn' })
    expect(s.getRun(s.listRuns()[0].id)).toMatchObject({ state: 'needs-human', ptyId: 'p8' })
    expect(cardKinds(s)).toHaveLength(0)
    expect(noteTexts(s)).toEqual([expect.stringContaining('needs-human')])
  })

  it('closes the terminal it started when the run was stopped while launching', async () => {
    const s = bootStore()
    const runtime = fakeRuntime({ ptyId: 'p7' })
    const createTerminal = runtime.createTerminal
    // 派发期间有人点了「停止」：run 在 createTerminal 还没回来时就转了 needs-human
    runtime.createTerminal = vi.fn(async (...call: Parameters<typeof createTerminal>) => {
      const created = await createTerminal(...call)
      s.finishRun(s.listRuns()[0].id, 'needs-human', Date.now())
      return created
    })

    const r = await dispatchTask({ ...base, permission: 'standard', store: s, runtime })

    // 不把状态改回 running（那是人按下的停止），也不留一个无人记账的会话
    expect(s.getRun(s.listRuns()[0].id)).toMatchObject({ state: 'needs-human', ptyId: 'p7' })
    expect(runtime.closeTerminal).toHaveBeenCalledWith('h1')
    // ok 的含义是「run 现在是 running 且终端归账本」：这里都不是，所以如实报 failed
    expect(r).toEqual({ failed: 'spawn' })
    // 一次停止只出一张卡：needs-human 的 run 自己就是那张卡，这里不能再写一张可见事件
    expect(s.listProjectEvents('p1').filter((e) => e.kind !== 'note')).toHaveLength(0)
    // 但账本里要留下它为什么被关掉，且原因说的是真实状态
    expect(noteTexts(s)).toEqual([expect.stringContaining('needs-human')])
  })
})

describe('recordSpawnedAgentLaunch: 接管分支', () => {
  it('claims the launch by env marker and never creates a manual-session run', () => {
    const s = bootStore()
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
    const s = bootStore()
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
      runtime: fakeRuntime({ ptyId: 'p9' })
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
    await dispatchTask({ ...base, permission: 'standard', store: s, runtime: fakeRuntime({}) })
    s.close()
    const reopened = reopen(filePath)
    expect(reopened.listRuns()).toHaveLength(1)
    expect(reopened.listOpenRuns()[0].state).toBe('running')
  })
})

# Steward M3：Router 循环与 worker 派发 —— 设计稿

Status: **rev5（2026-11-09，三轮共 12 份独立审查后重写）**。上游依据：

- 总设计 `2026-11-04-steward-design.md`（§4 Router↔管家会话、§5.4 管家循环、§7 关键流程、§10 里程碑 M3、§12 账本与权限）
- M1 交付：账本、恢复、四条承重不变量
- M2 交付 `2026-11-06-steward-m2-view-design.md`（视图、待你拍板、`handledAt` 确认、`launch-failed`）
- 审查记录与逐条裁定：`.superpowers/sdd/2026-11-09-steward-m3-router/reviews/00-index.md`

**Goal**：让管家**替人把一条任务可信地推进到底**——用户说一句，它派 worker 在项目 worktree 里执行，结束时以「命令证据 + 独立验收」判定，**证据通过但未经人过目之前绝不显示「完成」**；需要人时只升级有限的五类事项；每一步判断写进账本、可回放、可反驳。

**定位（写进界面，不留给用户自己撞上）**：M3 是「一条任务可信地落地」，**不是「无人值守」**。关掉 Orca、机器睡眠，管家就停——M3 没有进程外守护，也没有定时器之外的唤醒源（M4 才有 Watchdog 与 Trigger 引擎）。「下一个 task 自己启动」与多步拆解不在 M3；**per-task 独立 worktree 也不在 M3**（任务跑在项目现有 worktree 里）。

**一句话边界**：M3 加的是**判断与派发**，不是新的执行能力。执行仍走 Orca 的 PTY 与桌面终端创建路径；账本只记录，不裁决。

---

## 0. 四轮审查改掉的 34 个坑（执行者不要「简化」回去）

1. v8 只建表不加列，且 `inspectLedger` 版本白名单缺 7 → v7 账本升级后永久 unreadable。
2. 依赖新列的索引写进「加列之前」的步骤 → 老账本 `no such column` 回滚 → 永久打不开。
3. `LEDGER_TABLES_ADDED_IN` 漏登记新表 → 旧账本在迁移前就被判 unreadable。
4. 列描述只有类型，表达不了 `attemptCount INTEGER NOT NULL DEFAULT 0` → 老账本加列失败。
5. `triggerId` 藏在 `inputJson` 里做去重 → 两次独立事务，并发双派。
6. 重试计数只在内存；被拒 run 不结束 → 重启归零、孤儿 ready task。
7. `assessReport` 只看「有 diff + agent 退出码 0」→ 改一行 README 就过。
8. 权限「原样透传」→ Orca 默认 `full-access`；且 restricted 的真实 CLI 参数是 `--permission-mode default`，不是 `ask`。
9. 升级只有门没有出口（「已处理」后 Router 不消费）→ 卡片消失、工作卡死。
10. `createTerminal` 只建裸 shell；`dispatchTaskToWorker` 是往**已在跑 agent** 的终端注入 → 两者拼起来派给 shell。
11. 不给 `launchAgent`/`launchConfig` 时 spawn commit 根本不产生 `launchRecord` → 接管分支永远不会执行，run 永远 `ptyId=''`。
12. 接管用「cwd + argv 前缀 + 时间窗」匹配 → 会吞掉用户同一 worktree 的手工会话，也会漏掉慢启动。
13. `createTask` 自生成 id → 「Steward 与 orchestration 同 id」不可行（M3 因此不接 orchestration 派发）。
14. `observeRunExit` 在 `signaled/unknown` 提前 return → 「末尾回调」永远收不到这三类退出，任务静默卡死。
15. `steward_events.kind='command'` / 项目事件新 kind 不进 `rows.ts` 白名单 → 写入一条就把整本账读成 unreadable。
16. `RunState` 被塞进业务状态（`evidence-passed`）→ 进程事实与业务事实混在一列。
17. `runSerializedWrite` 拒绝嵌套 → 「两个 store 方法算一个事务」写不出来，必然抛 overlap。
18. daemon 准入模式：类默认 `observe`，但**生产启动方显式传 `enforce`**（`resolveTerminalSpawnAdmissionMode()` 只有设置 `ORCA_TERMINAL_SPAWN_ADMISSION=observe` 才回退）→ 「宿主不拦 3/8」的判断是错的。
19. **`createTerminal` 只给 `launchAgent/launchConfig`、不给顶层 `command` 与 `env`** → 起空终端、没有 `launchRecord`、`ORCA_STEWARD_RUN` 进不了进程环境 → 接管与 `verify` 全部失效（第三轮 P0，两份审查独立命中）。
20. **`agentArgs` 用数组、prompt 带引号/换行** → shell 拆分、恢复 `splitAgentArgs` 还原不了。
21. **pending 认领后无「已产出」可查** → 重投会派第二个 run。
22. **`tick:<epochMinute>` 跨项目撞唯一键** → 只有一个项目拿到 tick。
23. **`run-ended` 用 `eventAt` 做 id，但退出事件没有时间字段**。
24. **`signaled/unknown` 落终态 outcome** → M1 恢复出同一 run 后产出永远不可接受。
25. **失败卡片写 run `needs-human`** → 改写 M1 进程事实、让仍可恢复的 session 永久失联。
26. **「CLI 只读」与 `steward verify` 写事件矛盾**。
27. **报告文件 `<cwd>/.steward/report.json` 多 run 共用**，且 `git diff base..result` 漏未提交改动。
28. **缺 `attachLaunchPty` / `countRunsSince` / `findRunByPtyId`** → 接管写回、预算、hook 归因无落点。
29. **`answerPending` 与 `settleAcceptance` 分开写** → 「完成 + 卡片仍待拍板」的中间态。
30. **计划大量空体/恒真测试**、崩溃窗口测试互相重复、手动会话查询恒真。
31. **`signaled/unknown` 的卡片没有 kind** → `interrupted` 必须进三处白名单并计入可见待拍板集合，否则卡片永远不出现。
32. **构造启动选项时不带 runId、或把 `agentArgs` 当数组展开** → 身份标记写不进账本、`command` 拼成一串字符。
33. **`PreToolUse` 订阅只写在文档里** → 没有生产订阅点，绕过旁证永远不产生，`not-verified` 判定形同虚设。
34. **`buildStewardAgentArgv` 的 argv 与账本 `agentArgs` 混为一谈** → 一个是 token 数组、一个是 shell 引号串；解析函数都返回 `{ok, tokens}`，不是数组。

---

## 1. M3 的范围

### 做

1. **Router 运行时**：主进程内的判断循环（纯函数 `evaluate` + `runner` 编排 IO），只判断与协调，不执行代码。
2. **派发**：用户消息变成 `task`，Router 在**项目现有 worktree** 里派 `run`：桌面 `runtime.createTerminal` + `spawnIntent:'automation'` + `launchAgent`/`launchConfig`，靠 env 身份标记精确回填，不靠启发式。
3. **命令证据**：`orca steward verify -- <cmd>` 执行并记录**真实退出码**；报告由 worker 写 `<worktree>/.orca/steward/reports/<runId>.json`，Steward 在退出时读取并落 `report` 事件。
4. **完成判定（两段）**：证据核验 → `outcome='evidence-passed'`；独立只读验收会话给出结构化结论；**人「接受产出」后**才 `outcome='accepted'`，界面才显示「完成」。`steward_runs.state` 始终只是进程事实。
5. **升级给人**：五类可见状态（§2.4），其余静默；每类都有写入方、消费方与真实操作。
6. **待你拍板扩容**：M2 两类 + M3 三类（决策待批、证据通过待过目、长时间无进展）；预算耗尽与失败待处置在 M3 新出现，同列为待你拍板（共五类，见 §2.4）。
7. **接班会**：M2 的只读叙述补上「管家做了什么」的**精选**列表。
8. **依据链**：每个自动动作写一条 `decision`，存**不可变快照**、规则版本、派发参数与实际生效权限；可展开、可反驳。

### 不做（明确划界）

- **不做 Trigger 引擎**（GitHub / CI / IM）：M4。M3 的触发只有四种：用户消息、run 结束、人在待拍板上作答、进程内一分钟 tick。
- **不做 Watchdog、不做关掉 Orca 后的守护**：M4。tick 只在 Orca 运行时存在。
- **不做对话式管家**（多轮追问）：一次性判断；验收标准写不出就升级，不猜。
- **不做远端执行、不做自动合并、不做无人审批的生产变更。**
- **不做 per-task 独立 worktree**：任务在项目现有 worktree 里执行；隔离是 M4。
- **不做权限档升降**：显式写 argv，记录实际生效值；**full 档项目不自动派发**。
- **不做多步拆解与「下一个 task 自动启动」**：`parentTaskId` 只在 schema 预留。
- **不做 USD 计费**：M3 的预算按**账本里的 run 计数**近似（§2.4），金额口径 M4。

---

## 2. 核心设计问题与裁定

### 2.1 Router 凭什么可信：一次判断、不可变快照、可反驳

```ts
type StewardDecision = {
  id: number
  at: number
  projectId: string
  taskId: string | null
  runId: string | null
  /** 触发来源的稳定标识；表上有唯一索引。 */
  triggerId: string
  /** pending = 已认领未落定；applied = 结论与动作已落定。 */
  stage: 'pending' | 'applied'
  /** 判定当时的**不可变快照**（canonical JSON，键排序）与它的哈希。 */
  snapshotJson: string
  snapshotDigest: string
  ruleVersion: number
  input: { runIds: string[]; taskIds: string[]; message: string | null }
  rule: RouterRule
  verdict: { kind: 'dispatch' | 'retry' | 'escalate' | 'accept' | 'wait'; reason: string }
  produced?: {
    taskId?: string
    runId?: string
    dispatch?: {
      goal: string
      acceptance: { criteria: string[]; readonly: boolean }
      agent: string
      worktreeId: string
    }
    /** 从真实 argv 回读。enforced:false = 尽力而为，不是安全边界。 */
    permission?: {
      requested: 'standard' | 'restricted'
      effective: 'default' | 'acceptEdits' | 'full-access' | 'unknown'
      enforced: false
    }
  }
}
type RouterRule =
  | 'dispatch-task'
  | 'retry-run'
  | 'escalate-ambiguous'
  | 'accept-report'
  | 'budget-stop'
  | 'admission-deferred'
  | 'wait'
```

- **`rule` 是代码枚举**（`src/shared/steward-m3-types.ts` 唯一出处，main/renderer 都从这里导）；库层拒绝枚举外的值。
- **幂等**：`steward_decisions.triggerId` 唯一索引 + 单事务 `INSERT … ON CONFLICT DO NOTHING` 认领（§5）。
- **可复算**：`snapshotJson` 是**判定当时的完整输入副本**（不是哈希），CLI `--verify` 用它与 `snapshotDigest` 重算比对；因为存的是副本，历史实体后来变了也不影响复算。脱敏只在**输出层**（§5）。
- **可反驳**：每条 decision 可展开 input/reason/produced；「这判断不对」写入 `steward_router_overrides(projectId, rule, taskId?)`，**不撤销已发生的执行**。默认作用域「本任务 + 本规则」，可选「本项目此规则」，有撤销（删行）。被否决的规则在该作用域内**不得自动执行**，`evaluate` 改为 `escalate-ambiguous`，卡片提供「仅这一次批准」。
- **「看过」≠「拍板」**：`handledAt` 只表示人看过（badge 计数）；每张卡片另有回答动作（§2.4），回答写 `human-action` 并触发一次 `evaluate`。
- **决策只在结论确定后落定**：`claimTrigger` 先写 `stage='pending'` 占位；`evaluate` + 动作完成后，同一事务写 `stage='applied'` 与真实 rule/verdict/produced。绝不「先记 accept 再验收」。

### 2.2 派发：身份标记贯穿，先记账后启动

M3 **不接 orchestration 派发**（`createTerminal` 只建 shell；`dispatchTaskToWorker` 只向已在跑 agent 的终端注入；`createTask` 自生成 id）。派发走与 M1 恢复同一条桌面终端路径。

1. **准入**：`createTerminal` 带 `spawnIntent:'automation'`。生产 daemon 以 `enforce` 启动（`resolveTerminalSpawnAdmissionMode`，仅 `ORCA_TERMINAL_SPAWN_ADMISSION=observe` 回退），所以 3 并发 / 8 活性真实生效，并与 `automatic-restore` 共享同一预算。
   - `admit` → 继续；
   - `wait` / `defer(paused|live_cap|deadline|pressure)` → 写 `admission-deferred` 决策 + **静默**项目事件（不进待拍板）；记录 `retryAt`，由 tick 或下一次 `evaluate` 重试；累计超过 30 分钟 → 升级；
   - `refuse_retryable` → 升级给人。
2. **记账（单事务）**：`beginAttemptRun({ taskId, goal, acceptance:{criteria,readonly}, agent, permission, attemptOf, decisionId, worktreeId, baseSha, argv, env })` —— 一次写 task（若新）+ run（`state:'launching'`，含 `attemptOf`、`baseSha`、完整 `agentCommand/agentArgs/agentEnv/launchCommand/worktreeId`）+ `attemptCount += 1`。**先于** spawn。唯一例外是 `launchCommand`：记账时写成哨兵 `steward-begin:<runId>`（不是任何真实命令），由接管分支用 spawn commit 看到（`spawn-preflight.ts:176` 赋值）的真实命令覆盖——这样「账本里 launchCommand 不再以 `steward-begin:` 开头」就是「接管已落库」的可判定事实，否则记账与接管两步写同一个值，外部无法区分。界面与 CLI 视图层对以 `steward-begin:` 开头的 `launchCommand` 显示为「派发中」而不是当命令展示。
3. **启动**：`runtime.createTerminal('id:<worktreeId>', { presentation:'background', spawnIntent:'automation', cwd, env, command, launchAgent:'claude', launchConfig: { agentCommand:'claude', agentArgs, agentEnv } })`。**`command` 与顶层 `env` 必填**（已核对：runtime 见到 `launchConfig`/`launchAgent` 就当 caller 自带启动计划，`command` 为空则原样传给 spawn、起一个空终端；真实进程环境取自 `args.env`，`launchConfig.agentEnv` 只进账本与恢复配方）。
   - `command = buildShellCommandFromArgv(['claude', ...argv], resolveStartupShell(process.platform))`（`argv` 是原始 token 数组；`agentArgs` 是它的字符串形态，只供账本/`splitAgentArgs` 还原） —— 与 M1 恢复同一构造器，恢复重放的 argv 与首次启动一致。
   - `agentArgs` = `--permission-mode default|acceptEdits` + 任务 prompt（goal + 验收标准 + 「验收命令必须用 `orca steward verify -- <cmd>`」）；不含 `--append-system-prompt` 之类不可 replay 的临时路径。
   - `env` **只含两个标记**：`ORCA_STEWARD_RUN:<runId>` + `ORCA_STEWARD_TASK:<taskId>`；`launchConfig.agentEnv` 是同一份。**接管只认 `env.ORCA_STEWARD_RUN`**。
     - 基线由宿主 provider 合并，不在 Steward 侧复制：`local-pty-spawn-environment.ts:28,51` 的 `buildInheritedLocalPtyEnvironment(spawn.env, …)` 以 provider 进程的 `process.env` 为基底再并入 `explicitEnv`（`mergeGitConfigEnvProtocol`）。把 `process.env` 抄进 `env` 有两个坏处：整份进程环境（可能含密钥）会写进 `steward_runs.agent_env` 并被 CLI/UI 展示；且用主进程的陈旧副本覆盖 daemon 的实时环境。账本里的 `agentEnv` 因此只是「覆盖项」，恢复时由宿主补基线——与 M1 的语义一致。
   - 无窗口（headless）时拒绝派发并升级，不静默降级。
4. **接管**：spawn commit 的 `launchRecordFor` 需要 `launchConfig` + `launchCommand` + `agent==='claude'`（否则返回 null、什么 run 都不写）。满足后 `recordSpawnedAgentLaunch` 走**接管分支**：`agentEnv.ORCA_STEWARD_RUN` 指向的 run 存在、`state==='launching'`、`ptyId===''` → **一条条件 UPDATE 原子完成三件事**：回填（ptyId、taskId、agentArgs、agentEnv、worktreeId、`launchCommand` 覆盖哨兵）**并置 `state='running'`**，且**不新建 run**；否则走原路径。没有启发式、没有时间窗。
   - 置 `running` 必须在这次 UPDATE 里：只填 pty 不置状态，会让 run 永远停在 `launching`，此后任何写都推不动它。
   - 因为这次 UPDATE 已经把 run 推进到 `running`，第 5 步的写回在正常路径上必然 miss（条件 `ptyId=''` 不再成立），其作用退化为**幂等确认**：命中同 pty 的 `running` 视为成功，命中终态则终止刚起的终端并升级。
5. **写回**：`createTerminal` 返回的 `ptyId` 再写一次——正常路径已由接管写完，这里是**幂等确认**（同 pty 的 `running` → 成功；终态 → 终止刚起的终端并升级，不留无人记账的会话）；`permission.effective` 从**真实 argv** 解析（`--permission-mode default|acceptEdits`、`--dangerously-skip-permissions`），记 `enforced:false`。
   - **`agentCommand` / `launchCommand` 记完整命令行**（`buildShellCommandFromArgv(argv)`，与 M1 的 `claude '--dangerously-skip-permissions'` 同风格），不记裸 `'claude'`：`plan-recovery.ts` 的 `baseArgv` 只要 `agentCommand` 非空就只用它，记裸命令会让恢复重放丢掉 `--permission-mode` 与 prompt（既违反「恢复重放的 argv 与首次启动一致」，也会把 restricted 派发在恢复后降级成默认权限档）。

**权限映射（核对过真实 CLI）**：`restricted → --permission-mode default`；`standard → --permission-mode acceptEdits`；`full` 项目**不自动派发**（消息一律转「决策待批」，人确认后才派，且派发用该次确认）。

**重试**：同一 task 的新 run，`attemptOf` 指向被拒 run；被拒 run 的**进程事实**不变（M1 写的 `finished`/`failed` 保持），业务结论写 `steward_run_outcomes='rejected'`。`MAX_ATTEMPTS = 1`。

**崩溃可见性**：kill 在记账后/启动前 → 一条 `launching` + `ptyId=''`，boot 判 needs-human；kill 在启动后/接管前 → 同上，但进程在跑，boot 的活体探测会把它认成「活着但无记录」并升级给人（不双开）。

### 2.3 完成判定：进程事实、证据、业务结论三者分离

```
run 退出（M1 写进程事实：finished / failed / 留飞；M3 另收一份通知，见 §5）
  ├─ cause ∈ {signaled, unknown, 缺省} → 不写 outcome（M1 会留飞并在下次 boot 恢复同一个 run；`operator_close` 不在此列，它写 not-verified）
  │     （写终态会让恢复后的产出永远无法被接受）只写一条 `interrupted` 项目事件（`dedupeKey=interrupted:<runId>`，进「失败待处置」卡片）；恢复后同一 run 的证据仍可走 evidence-passed
  ├─ 报告缺失 / 证据不合格 / 验收不通过 → outcome='rejected'
  │     ├─ attemptCount ≤ MAX_ATTEMPTS → 派新 attempt（同 task，带验收反馈）
  │     └─ 用尽 → outcome='failed' → 「失败待处置」卡片
  ├─ 绕过 verify / operator_close 无报告 → outcome='not-verified' → 「失败待处置」卡片
  └─ 证据合格 + 验收通过 → outcome='evidence-passed' → 「证据通过待过目」卡片
       人「接受产出」→ 同一事务：outcome='accepted' + accept 决策（decidedBy:'human'）
       人「带反馈重做」→ 旧 run 结论写 `rejected`（`decidedBy='human:redo-output'`，这是 `evidence-passed` 唯一允许的降级）+ 按重试规则派新 attempt（反馈拼进 goal）
```

**证据（不采信自述）**

- **命令事件**：验收命令必须经 `orca steward verify -- <cmd>` 执行（**唯一会写账本的 CLI 子命令**，走 `openLedger(stewardLedgerPath())`，必要时先完成迁移；其余 CLI 一律只读）。
- **报告**：worker 把报告写到 `<worktree>/.orca/steward/reports/<runId>.json`（按 run 唯一，互不覆盖），结构 `{ runId, summary, commands: { command, exitCode }[], risks }`；文件内 `runId` 必须与当前 run 一致，否则视为缺失。run 退出时 Steward 读取并落 `steward_events.kind='report'`。报告缺失 → 不合格。
- **报告命令必须逐条命中 `command` 事件**（退出码一致），且末条退出码为 0。命中口径：`command` 事件记录的是 `verify` 收到的 argv 经同一 shell 规则引号化后的文本，worker 报告里写的往往是原始命令；因此**两边都按 `resolveStartupShell` 的 tokenizer 分词后比较 token 数组**（引号风格与多余空白不影响判定），任一侧无法解析时退回原串相等。实现唯一出处：`commandsMatch`（`router/evidence.ts`）。
- **变更范围**：派发时记 `baseSha`（`git rev-parse HEAD`）；退出时合并三处：`git status --porcelain`（worktree + index 的修改）、未跟踪文件、`git diff --name-only <base>..HEAD`（已提交的部分），去重。**删除也是变更**（只删源码同样是产出），不按状态字母过滤，只取路径。M3 不自动提交，只比对提交树会漏掉实际产出。只读任务（`acceptance.readonly=true`，派发时显式声明并持久化）不要求变更，但仍要求命令事件。非只读任务变更只含 README/注释/文档扩展名（清单：`.md .txt .rst`、路径含 `docs/`、`README`）→ 不合格。
- **绕过旁证**：工具调用 fan-out 在**执行之后**（PostToolUse / PostToolUseFailure 两半，即真正跑到过 shell 的调用）取 `tool_input.command`，**按 shell 引号切分**成段，判定其中是否存在真实调用「`… steward verify`」（相邻两段分别为 `steward` 与 `verify`，且前面一段是 orca 可执行名）；不满足且包含了 `Bash` 调用 → 写 `evidence-bypass` 事件，该 run 降级为 `not-verified`。**勘误（2026-12-14，实测）**：原判 `PreToolUse`（执行前）。权限层拒绝的调用只触发 `PreToolUse`、不触发任何 Post 事件（测试机探针 hook 日志仅一行 `PreToolUse`），而验收标准说的是「执行过的命令」——执行前判定会把 `--help` 这类被拒的尝试也记成绕过（12-13 实测：一条被拒的 `ledger list` 与一条真跑了的 `suggest --help` 共同把合格报告判成 `not-verified`）。改为只判执行之后：被拒=没执行=不记账；真正绕过 verify 跑掉的命令仍被记账。
- **agent 进程退出码不进入判定。**

**独立验收**：独立、只读上下文的会话，输出 `{ verdict:'accept'|'reject', criteria:[{criterion, met, evidenceRef}] }`。通过条件：`verdict==='accept'`、**覆盖派发时声明的每一条 criterion**（缺一即不通过）、每条 `met===true`、每条 `evidenceRef` 命中本 run 的 `command` 事件 id。

**业务结论**：`steward_run_outcomes(runId, taskId, outcome, evidenceJson, decidedBy, at)`，`outcome ∈ {evidence-passed, accepted, rejected, failed, not-verified}`。**转移表是唯一事实源**（`router-rows.ts` 的 `OUTCOME_SUCCESSORS`）：

| 当前                                   | 允许的下一结论                                                       |
| -------------------------------------- | -------------------------------------------------------------------- |
| 无行                                   | `evidence-passed` / `rejected` / `failed` / `not-verified`           |
| `evidence-passed`                      | `accepted`（人接受）/ `rejected`（人「带反馈重做」——唯一的降级出口） |
| `rejected`                             | `evidence-passed`（重试 attempt 成功）/ `failed`（重试用尽）         |
| `accepted` / `failed` / `not-verified` | 终态，只能原地重复                                                   |

**界面与接线只认 `accepted` 作为「完成」**。

### 2.4 升级给人：五类可见，其余静默

**五类**卡片由六个 kind 承载：「失败待处置」这一类有两个 kind（`router-error` 普通失败 / `interrupted` 被中断仍在飞），共用一张卡片，标题与操作按 kind 区分。kind → 类别的映射是**一一指定**的，界面不得自行推断：

| kind               | 属于哪一类                   | 卡片标题                       |
| ------------------ | ---------------------------- | ------------------------------ |
| `decision-pending` | 决策待批                     | 「需要你拍板」                 |
| `evidence-passed`  | 证据通过待过目               | 「证据通过，等你过目」         |
| `router-error`     | 失败待处置（普通失败）       | 「这一轮失败，需要处置」       |
| `interrupted`      | 失败待处置（被中断，仍在飞） | 「进程状态未知（可能仍在跑）」 |
| `budget-stop`      | 预算耗尽                     | 「今天的预算用完了」           |
| `stalled`          | 长时间无进展                 | 「2 小时没有新进展」           |

`admission-deferred` 不是可见类（静默排队），不进徽标、不出卡片。

| 可见类型                     | 触发                                                                                  | 写入方                                                                                                                                                                                                                                                                                                                                                                                                                                              | 卡片操作（都有真实消费者）                                                                                                                                                                                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 决策待批                     | `escalate-ambiguous`（写不出验收标准 / full 档派发 / 规则被否决 / Router 自身失败）   | `runner` 写项目事件 `decision-pending`（`dedupeKey=decision:<id>`）                                                                                                                                                                                                                                                                                                                                                                                 | 批准这一次并派发 / 驳回（写 override；**不改 task 状态**，task 沿用 M2 的聚合派生）                                                                                                                                                                                      |
| 证据通过待过目               | 证据 + 验收通过                                                                       | `runner` 写 `evidence-passed`（`dedupeKey=evidence:<runId>`）                                                                                                                                                                                                                                                                                                                                                                                       | 接受产出（`answerPending` 同事务写 `accepted`）/ 带反馈重做（派新 attempt，反馈拼进 goal）                                                                                                                                                                               |
| 失败待处置（普通失败）       | 重试用尽 / 报告缺失 / 证据不合格 / 绕过 verify / **`operator_close` 无报告**          | `runner` 写 outcome（重试用尽→`failed`；`operator_close` 无报告与绕过 → `not-verified`）+ 项目事件 `router-error`（`dedupeKey=failure:<runId>`；没有 run 时依次退到 `failure-task:<taskId>`、`failure-project:<projectId>`——2026-11-14 修复轮定：无 run 的失败卡若按决策 id 建键，每个 tick 都会新开一张、徽标每分钟 +1。**已 handled 的失败卡不吞下一次失败**：同键卡被处理过之后，再失败用带时间戳的新键另开一张）；**不改 `steward_runs.state`** | 标记已处理（`acknowledge`，只写 handled）/ 重试一次（派新 attempt；卡片没有 run 时不出现该按钮）/ 放弃（写 override 关掉该任务的自动重试）                                                                                                                               |
| 失败待处置（被中断，仍在飞） | **仅** `signaled`、`unknown`（含退出事件缺省）：M1 会留飞并在下次 boot 恢复同一个 run | **不写 outcome**（写了会让恢复后的产出永远不可接受）；只写 `interrupted` 项目事件（`dedupeKey=interrupted:<runId>`）；不改 run 状态                                                                                                                                                                                                                                                                                                                 | 标记已处理 / 重试一次（派新 attempt，不碰原 run）/ 停止（对**仍在飞**的 run 走 runtime 终止通道转 needs-human）                                                                                                                                                          |
| 预算耗尽                     | 项目当日 run 数 ≥ 20 或全局 ≥ 200（ledger 计数，M3 的近似预算）                       | `budget-stop` 决策 + 项目事件 `budget-stop`（`dedupeKey=budget:<projectId>:<day>`）                                                                                                                                                                                                                                                                                                                                                                 | 标记已处理（`acknowledge`，只写 handled；卡片如实写「今天不再派新任务，明天 00:00 恢复」）。2026-11-13 控制器裁定：原设计「仅查看、无操作按钮」会让这张每日一写的卡没有任何消费路径——handled 永远为 false，徽标与待拍板列表按天无界增长；故加 `acknowledge` 作为唯一操作 |
| 长时间无进展                 | run 在飞且 2 小时无新 `command`/`report` 事件                                         | `stalled` 项目事件（`dedupeKey=stall:<taskId>`）                                                                                                                                                                                                                                                                                                                                                                                                    | 标记已处理（`acknowledge`）/ 要求停止（`stop-run`，转 needs-human）                                                                                                                                                                                                      |

`operator_close` 是**确定的进程事实**（用户亲手关了终端，M1 写 `finished`），因此它属于「普通失败」而非「仍在飞」；只有 `signaled` / `unknown` / 缺省三态才交回 M1 留飞。

**静默**：重试成功、等待、准入 deferred、正常完成——只进接班会精选列表。

**所有回答都有持久化协议（单事务）**：`answerPending({ eventId, action, decisionId?, feedback?, outcome?, runId? })` 一次提交写「人类动作事件 + 卡片 handledAt + 决策 applied + 可选 outcome」，任一失败全部回滚。`human-action{ action, targetId, scope? }`，`action ∈ {approve-dispatch-once, reject-dispatch, accept-output, redo-output, acknowledge, retry-once, stop-run}`；回答与「消费这张卡」**同一事务**写入，然后触发一次 `evaluate`。`approve-dispatch-once` 携带 `decisionId`，只放行这一次派发（不写 override）。

---

## 3. 账本增量（schema v8）

```
v7 → v8（三个有序步骤，各自在同一个事务里）
  步骤 1（建表 + 不依赖新列的索引）：
    + steward_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, projectId TEXT NOT NULL,
        taskId TEXT, runId TEXT, triggerId TEXT NOT NULL UNIQUE,
        stage TEXT NOT NULL, ruleVersion INTEGER NOT NULL DEFAULT 1,
        snapshotJson TEXT NOT NULL, snapshotDigest TEXT NOT NULL,
        at INTEGER NOT NULL, rule TEXT NOT NULL, verdictKind TEXT NOT NULL,
        reason TEXT NOT NULL, inputJson TEXT NOT NULL, producedJson TEXT)
        INDEX (projectId, id) / (taskId, id)
    + steward_router_overrides (id INTEGER PK AUTOINCREMENT, projectId TEXT NOT NULL,
        rule TEXT NOT NULL, taskId TEXT, createdAt INTEGER NOT NULL)
    + steward_run_outcomes (runId TEXT PRIMARY KEY, taskId TEXT NOT NULL,
        outcome TEXT NOT NULL, evidenceJson TEXT NOT NULL DEFAULT '{}',
        decidedBy TEXT NOT NULL DEFAULT 'auto', at INTEGER NOT NULL)
  步骤 2（加列，带类型/约束/默认值）：
    steward_tasks  + parentTaskId TEXT NULL
                   + handledAt INTEGER NULL
                   + attemptCount INTEGER NOT NULL DEFAULT 0
                   + acceptanceJson TEXT NULL      -- {criteria,readonly} 的结构化验收
    steward_runs   + attemptOf TEXT NULL
                   + baseSha TEXT NULL
    steward_project_events + runId TEXT NULL
                   + taskId TEXT NULL
                   + dedupeKey TEXT NULL
  步骤 3（依赖新列的索引）：
    UNIQUE INDEX steward_project_events_dedupe ON steward_project_events (projectId, dedupeKey)
      WHERE dedupeKey IS NOT NULL
    -- 注意：SQLite 要求 UPSERT 的冲突目标带上与部分索引完全相同的谓词，
    -- 否则首写即报 "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint"：
    --   INSERT … ON CONFLICT(projectId, dedupeKey) WHERE dedupeKey IS NOT NULL DO NOTHING
```

- **迁移结构**：`MIGRATION_STEPS` 的每项从字符串改为 `{ sql: string; columns?: readonly LedgerColumn[] }`，`LedgerColumn = { table, column, type: 'INTEGER'|'TEXT', notNull?: true, default?: string }`；`addMissingColumns` 按声明拼 `ADD COLUMN x TYPE [NOT NULL] [DEFAULT v]`。删除 `step === MIGRATE_V6_TO_V7_SQL` 特判。
- **版本白名单单一事实源**：`inspectLedger` 用 `version !== LEDGER_SCHEMA_VERSION && !(version in MIGRATION_STEPS)`；`LedgerVersion = 1|…|7`，`MIGRATION_STEPS` 每档追加 v8 三步、新增 `[7]`。
- **按版本引入的表**：`LEDGER_TABLES_ADDED_IN = { steward_project_events: 6, steward_decisions: 8, steward_router_overrides: 8, steward_run_outcomes: 8 }`；`addedLater` 由它生成（`version < introducedIn` 的表不参与存在性检查）。
- **新建账本**：`CREATE_LEDGER_SQL` 同步加全部新表/列/索引；`LEDGER_TABLE_COLUMNS` 同步（否则新账本被判 unreadable）。
- **`handledAt` 归属**：M3 的待拍板**一律落项目事件行 / run 行**（`setHandledColumn` 已有写入口）；`steward_tasks.handledAt` 与 `parentTaskId` 只预留不读写。
- **事件 kind（三处必须同步：`ledger/types.ts`、`ledger/rows.ts` 白名单、`shared/steward-view-types.ts`）**
  - `steward_events.kind` += `'command'`、`'evidence-bypass'`
  - `steward_project_events.kind` += `decision-pending | evidence-passed | budget-stop | admission-deferred | stalled | router-error | interrupted`
  - **可写集合 ≠ 可见待拍板集合**：`isPendingProjectEventKind` 只含 `decision-pending | evidence-passed | budget-stop | stalled | router-error | interrupted`（`admission-deferred` 静默，不进徽标）。
- **`RunState` 不变**（不加业务状态）。
- **复合写入口**（`runSerializedWrite` 不可嵌套）：`beginAttemptRun({…, decisionId})`（把 decisionId 写进 run 的 `started` 事件，认领补做就靠它查）、`settleAcceptance({decisionId, outcome})`（自动路径）、`escalateOnce({projectEvent, runId, event})`、`answerPending({eventId, action, …})`（人工路径，一次提交），各自一次提交。
- **三个查询**：`attachLaunchPty(runId, ptyId)`（条件 UPDATE：`WHERE id=? AND state='launching' AND pty_id=''`，同时置 `running`）、`countRunsSince(since, projectId?)`（预算事实源）、`findRunByPtyId(ptyId)`（hook 归因）。

---

## 4. 与 Orca 现有能力的关系

| 事项                                         | 归谁                                          | 依据               |
| -------------------------------------------- | --------------------------------------------- | ------------------ |
| 业务事实（task 目标 / 验收 / 进展 / 完成）   | **Steward 账本**（含 `steward_run_outcomes`） | 总设计 §12         |
| 进程事实（PTY 生命周期 / 退出原因 / 退出码） | **M1 账本 + PTY provider**                    | `run-lifecycle.ts` |
| agent 启动与终端                             | **桌面 `runtime.createTerminal`**             | 恢复路径先例       |
| orchestration 的 task / dispatch / attention | **M3 不参与**                                 | 见下               |

**不接 orchestration 派发的三条硬理由（已核对）**：`dispatchTaskToWorker` 只向已在跑 agent 的终端注入；`DURABLE_EXIT_PROOF` 证明 custody 释放而非进程退出，且经该路径永远不会 `exited`；`createTask` 自生成 id 且挂在 coordinator Run 下。M3 放弃它的 circuit breaker 与 fleet 视图，换来一条自己能完整解释的链路。M4 若要接 fleet，另写适配。

**worker 提示词约束**：禁止 `ask` 与 `decision_gate`（避免与 Steward 待拍板形成双徽标）；要问人只能写进报告的 `risks`。

**生产接线（必须交付，不是测试替身）**：① `RouterSession`（常驻 claude，草拟 goal/acceptance 与独立验收两处调用，失败/超时 → `router-error` 升级）；② 消息入口（管家视图输入 → IPC `submitMessage`）；③ 退出入口（`observeRunExit` **在提前 return 之前**发 `run-ended`，覆盖 signaled/unknown）；④ 证据入口（`steward verify` + report 读取）；⑤ 预算事实源（账本 run 计数）。

---

## 5. Router 运行时形态

- **进程**：主进程内，与账本同进程；启动晚于 boot（`steward-boot-ordering.ts` 的 `await boot()` 之后）；所有 `submit` 经**同一条串行队列**（进程内单 waiter 链），排队期间不读快照。
- **形态**：`evaluate(snapshot, trigger) → RouterVerdict` 纯函数（无 IO、无 `Date.now()`，时间从 snapshot 传入）；模型只负责「草拟 goal/acceptance」与「独立验收结论」，都以结构化输出进入纯函数输入。
- **触发（四种）**：
  1. 用户消息 → `{kind:'message', id, projectId, text}`；
  2. run 结束 → `{kind:'run-ended', id:'run:<runId>:<incarnationId ?? ''>:<code>', projectId, runId, cause, exitCode}`（`code` 为 `exit:<exitCode>` 或 `cause:<cause>`；同一 run 同一退出事实只触发一次），在 `observeRunExit` **提前 return 之前**发出（未关闭的 run 也要通知）；
  3. 人的回答 → `{kind:'human-action', id, projectId, action, targetId}`；
  4. **tick** → `{kind:'tick', id:'tick:<projectId>:<epochMinute>', projectId}`，主进程每 60s 一次：重试到期的 deferred 派发、停滞扫描、超 30 分钟的 deferred 升级。M3 的 tick 只在 Orca 运行时存在。
- **幂等**：`claimTrigger` 单事务 `INSERT … ON CONFLICT(triggerId) DO NOTHING`。
  - `claimed:true` → 读快照 → `evaluate` → 动作 → `settleDecision`（`stage='applied'` + 真实结论 + produced）。
  - `claimed:false && stage='applied'` → 直接返回。
  - `claimed:false && stage='pending'` → 按证据判定：本次 decision 已产出实体（账本里有同 trigger 的 run / 项目事件）→ 补 `applied` 返回；没有 → 接管重做（派发有第二道保险：接管只认 `ptyId=''` 且 env 标记匹配的 launching run）。
- **规则顺序**（数组，逐条 `applies`）：`escalate-ambiguous`（override / full 档 / 无验收标准 / Router 失败）→ `accept-report` → `retry-run` → `budget-stop` → `admission-deferred` → `dispatch-task` → `wait`。**结算先于预算与准入**：预算只阻止新的启动，不吞掉已完成 run 的回报。
- **快照**：`listOpenRuns()` + **触发目标 run（可含终态）** + `listTasks()` + 报告/命令事件/验收结论 + 预算计数 + 未处理升级项 + override + 项目权限 + `now`；全量读取，不按「近期」窗口截断。
- **可回放**：`snapshotJson` 是判定输入的 canonical 副本（键排序、去掉易变字段），`snapshotDigest = sha256(snapshotJson)`；CLI `--verify <id>` 重算 digest 并打印快照。**脱敏只在输出层**：`message`、`reason`、`produced.dispatch.goal`、`acceptance.criteria` 默认打码；**事实字段必须可见**（不被打码）：`dispatch.runId/taskId/agent/worktreeId/readonly`、`dispatch.permission.requested/effective/enforced`、`escalation.kind/projectEventId`、`outcome`，`--include-sensitive` / `includeSensitive:true` 才出原文。**`--verify` 打印的快照例外**：它是 canonical JSON 本体（打了码就无法与 digest 复算），因此 `--verify` 一律输出未脱敏快照，并在输出的第一行显式注明「以下为未脱敏快照」；`--json` 里带 `snapshotMasked:false`。
- **降级与安全**：Router 不持有 Bash / 文件写工具，工具集是代码白名单；模型调用失败/超时/返回空 → `router-error` 升级，不 wait。

---

## 6. 界面增量（M3）

1. **接班会「管家做了什么」**：只列 dispatch / accept / escalate / 被否决的；其余折叠为一行汇总；默认自 `lastSeenStewardAt` 起，上限 50 条。
2. **待你拍板**五类卡片（§2.4），每张都有可点操作与真实消费者；`admission-deferred` 不出卡。
3. **项目台账** task 视角：run 显示 `attemptOf` 链与权限实际生效值；「手动会话」作为「未派发会话」分组，不与真 task 混排。
4. **定位提示**：常驻「管家只在 Orca 运行时推进；关闭即停（M4）」，以及「最近一次判断在 X 分钟前」。
5. **完成口径**：`outcome='accepted'` 之前不出现「完成」字样；`finished` 只显示为「进程已退出」。

---

## 7. 风险

| #   | 风险                     | 处置                                                                                                                                                  |
| --- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | 接管误认用户手工会话     | 只认 `agentEnv.ORCA_STEWARD_RUN` 精确匹配 + `ptyId=''` + `launching`；无时间窗启发式                                                                  |
| R2  | Router 判断不稳定        | 纯函数 + 固定输入确定性单测；模型输出结构化校验                                                                                                       |
| R3  | 成本失控                 | 硬上限 §2.4 + full 档不自动派发                                                                                                                       |
| R4  | 执行者验收自己           | 独立只读上下文 + 验收必须覆盖全部 criterion 且命中命令事件                                                                                            |
| R5  | 崩溃后重复/丢失触发      | `triggerId` 唯一 + `stage` + 按证据补做                                                                                                               |
| R6  | 「以为完成其实没有」     | 完成只认 `outcome='accepted'`                                                                                                                         |
| R8  | 伪造完成                 | `verify` 真实退出码 + 报告命令逐条命中 + 绕过旁证 + 工作区变更（含未提交）                                                                            |
| R9  | 重试链失控               | `attemptCount` 持久化 + 复合写入口                                                                                                                    |
| R10 | 进程事实被当完成         | 状态机不动；`operator_close` 无报告 → `not-verified`                                                                                                  |
| R11 | daemon 被切回 observe    | 3/8 不生效；文档标注，不重复实现第二套计数                                                                                                            |
| R12 | 命令证据缺失             | 无 `command` 事件 → 判不合格                                                                                                                          |
| R13 | tick 依赖 Orca 进程      | 明确写进界面与验收：关掉 Orca 就停                                                                                                                    |
| R14 | 绕过 verify              | `PreToolUse` 对 `tool_input.command` **按 shell 引号切分**后判定是否存在真实的 `… steward verify` 调用段；`printf 'steward verify'; pnpm test` 判绕过 |
| R15 | 未提交改动被漏算         | 变更范围 = `git status --porcelain`（worktree + index，**含删除**）+ 未跟踪文件 + `base..HEAD` 提交，合并去重、不按 status 字母过滤（M3 不自动提交）  |
| R16 | 失败卡片改写 M1 进程状态 | 不改 `steward_runs.state`；「失败待处置」只由 outcome + 项目事件表达；只有仍在飞的 run 在用户点「停止」时转 needs-human                               |
| R17 | 报告残留                 | 报告路径按 run 唯一：`<worktree>/.orca/steward/reports/<runId>.json`，且文件内 `runId` 必须与当前 run 一致，否则视为缺失                              |
| R18 | 触发 ID 冲突             | tick = `tick:<projectId>:<epochMinute>`；run-ended = `run:<runId>:<incarnationId ?? ''>:<code>`（退出事件无时间字段，用 PTY 身份做稳定键）            |

---

## 8. 验收口径

1. **可复算**：`orca steward ledger decisions --verify <id>` 能打印判定当时的完整快照并与 digest 匹配；改掉历史实体后仍可复算。
2. **不可伪报**（反例缺一即不通过）：① 无变更；② 只改 README/注释/文档；③ 报告命令清单为空；④ 验收 `evidenceRef` 不存在；⑤ 无任何 `command` 事件；⑥ `operator_close` 无报告；⑦ 验收只覆盖部分 criterion 或 `met:false`；⑧ 绕过 `verify` 直接跑命令。
3. **幂等**：同一 trigger 投两次只产生一个 run、一条决策；认领后动作前崩溃，重投补上动作；动作后崩溃，重投不重复。
4. **崩溃安全**：三个窗口（记账后启动前 / spawn commit 回调前 / commit 后 pty 回填前）故障注入；重启后不双开、无幽灵 run，残留的 `launching` run 在界面可见。
5. **静默**：成功推进只有一张「证据通过待过目」卡（完成前必须有人过目），其余不产生待拍板项；接受后清除。
6. **权限**：restricted 派出的 argv 含 `--permission-mode default`；standard 含 `acceptEdits`；full 档消息不自动派发。
7. **不落手动会话**：派发 run 的 `taskId` 等于 Steward task，且没有额外的手工会话 run。
8. **定位如实**：关掉 Orca 一晚，次日无任何自动推进。
9. **预算**：预算到顶不派新任务，但已跑完的 run 仍完成结算。

---

## 9. 里程碑切分

| 段  | 内容                                                                              | 独立可验收                                           |
| --- | --------------------------------------------------------------------------------- | ---------------------------------------------------- |
| A   | schema v8（三步迁移 + 全部 kind/白名单）+ 决策/override/outcome 读写 + CLI 复算   | 是（v1–v7 升级、并发升级、新建账本、CLI 复算与脱敏） |
| B   | 派发（身份标记 + 准入 + 接管 + 故障注入）+ 证据链（`verify` / 报告 / SHA）        | 是（真实 spawn 集成 + 三个窗口注入）                 |
| C   | Router（规则 / 认领 / 串行队列 / 结算 / 五类升级）+ 触发接线（含 signaled）+ tick | 是（幂等、结算优先、tick 驱动）                      |
| D   | 界面增量 + 端到端（八类反例 + M1 崩溃矩阵回归）                                   | 是                                                   |

M4（Trigger 引擎、Watchdog、7x24 守护、per-task 隔离、USD 计费）另写设计。

# Steward M4：事件、守护与自愈 —— 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让管家从「你打开 Orca 才推进」变成「你不在时也在推进」：外部事件（GitHub / IM / 定时）能叫醒它、关掉窗口也能继续、worker 各自在独立 worktree 里并行、卡住或连败会被看门狗接手、应用升级不打断在跑的任务，回来先看到成果清单。

**Architecture:** 十段、按 §13 顺序，前一段不完成不开工后一段。**第 1 段是纯视图**（不依赖新进程形态）；**第 2 段是账本 v9 与迁移过渡态**——因为后面每一段都要写 v9 结构（租约、触发表、游标、预占、remote refs 全在 v9），若先上守护外壳就等于先把用户库迁到 v9 而跨版本 verify 兼容还没做。其后依次是守护外壳、看门狗、verify 写入契约、worktree、Trigger、失败升级聚合、计费、升级续跑验收。

**Tech Stack:** TypeScript · Electron 主进程 · node:sqlite（`SyncDatabase` + `runSerializedWrite` 的 `BEGIN IMMEDIATE`）· React 19 renderer · vitest · codex CLI（子代理）

**Spec:** `docs/superpowers/specs/2026-11-15-steward-m4-events-and-self-healing-design.md`（**定稿 v5**；§11.1/§11.3/§11.4 是三轮 codex 复核的逐条裁定，**不可绕过**）

---

## 全局约束（违反任一条 = 返工）

- **设计稿是冻结的定稿**。实现中发现设计稿有错，**停下来报告**，不要在实现里悄悄改口径；设计稿的修改要单独一轮并记录到 `.superpowers/sdd/2026-11-15-steward-m4/progress.md`。
- **每条验收必须写出使它变红的变异**。写不出变异的验收不算验收（三轮复核抓到我 5 次「验收恒真」：元数据哈希、周期采样、错误负向对照、`steward.sqlite` 文件名、`--verify` 比摘要）。每个 Task 的验收段落里必须列出「变异 → 期望结果」。
- **迁移纪律**：只 in-place `ALTER`/`CREATE`；单事务；`PRAGMA user_version` 最后写；ALTER 冲突用 `PRAGMA table_info` 守卫；**永不重建、永不删表**；列声明带 `type/notNull/default`。
- **v9 迁移必须纯追加**：新增表 + 可空列 + 新索引；不删列、不重命名、不加无默认值的 NOT NULL 列。这是 C-M4-19 过渡通道的前提。
- **schema 登记四处齐改**：`schema.ts:3` `LEDGER_SCHEMA_VERSION`、`:26-38` `LEDGER_TABLES_ADDED_IN`、`:55-133` `LEDGER_TABLE_COLUMNS`、`:134-260` `CREATE_LEDGER_SQL`，加 `migration-steps.ts` 的每个源版本 tier 末尾。**漏一处 = 旧账本永久 unreadable。**
- **kind 三处同步**：`ledger/types.ts`、`ledger/rows.ts` 白名单、`shared/steward-view-types.ts`。
- **单一写入口**：renderer 不写账本；CLI 只读，唯一例外是 `appendCommandEvidence`（第 5 段）。
- **事务不可嵌套**：任何「两件事算一个事务」必须做成 store 的一个方法（`runSerializedWrite` 拒绝嵌套）。
- **创建 attempt 只有一个入口**：所有新 attempt 都必须经过 `startAttempt`（`router/runner-actions.ts`），暂停/过渡模式/预算的检查都放这里，**不要**在七条规则的 `applies` 里各写一遍。
- **不杀进程**：不得 `pkill` / `killall`；不得启停 Orca 或 dev 实例；不得删别人的 `.git/index.lock`。
- **不 `git checkout --` / `git checkout .` / `git stash` / `git clean`**。变异检查用 `cp` 备份 + `grep`/`shasum -c` 证明落盘与还原。
- **测试**：`pnpm vitest run --config config/vitest.config.ts <files>`；不跑全仓 `pnpm lint` / 全仓 `pnpm test`。
- **提交**：`feat(steward): …` / `fix(steward): …`，末尾 `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`。
- **不合并、不推送**：等用户单独拍板（本仓库是 fork，Steward 只快进合并到本地 `main`，绝不上游提 PR）。
- **开工前建分支**：`git switch -c feat/steward-m4`。

## Review Focus（每段独立验收）

| #   | 输入 / 条件                                                | 合理预期                                                                                                  | 归属 Task |
| --- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------- |
| 1   | 有已验收 / 待过目 / 进行中 / 重试中 / 已放弃五种状态的账本 | 成果段按五态分组正确；「改了什么」全部来自 `command` 事件与改动集合，不来自 worker 自述                   | 1         |
| 2   | v1–v8 账本                                                 | 全部可迁移到 v9，行与 `handledAt` 原样，`user_version=9`                                                  | 2         |
| 3   | v8 库 + 新二进制（过渡模式）                               | 不 boot router、不写 v9 表、单实例；`appendCommandEvidence` 可写；排空点可达；迁移后新能力可用            | 2         |
| 4   | 旧 v8 verifier 的长命令跨越升级                            | `command` 事件仍被记录；写不进时输出 `evidence: missing` 且不冒充成功                                     | 5         |
| 5   | orcad 持 router、桌面只观察                                | 桌面能读进度、能答卡（经 `steward.humanAction`）；orcad 不可达时按钮变「不可达」并记 `answer-undelivered` | 3         |
| 6   | 两个进程同时抢租约                                         | 只有一个成为 owner；旧持有人写决策被 fencing 拒绝                                                         | 3         |
| 7   | 同一外部对象两条事件并发                                   | 只产生一个 task，另一条记 `merged`                                                                        | 7         |
| 8   | 卡死的 run                                                 | 确认进程已死才写 `failed`；`ptyKilled:false` 时只出卡不派替补                                             | 4         |
| 9   | 项目暂停 / 全局暂停 / 过渡模式                             | 六条产生新 attempt 的路径全部被拦；恢复后只派一次                                                         | 4         |
| 10  | 改 `rule` 的假决策                                         | `--verify` 必须 `matched:false`；旧行返回 `legacy-unverifiable`                                           | 2         |
| 11  | 并发 5 个 task 抢 $5 预算                                  | 只放行到上限；结算幂等；10 小时长 run 不被当孤儿回收                                                      | 9         |
| 12  | 升级（模拟 orcad 退出重启）期间的 in-flight run            | 守护形态：worker 不掉、无孤立 run；窗口形态：`--resume` 续上并标注                                        | 10        |

---

## 文件结构

```
src/renderer/src/components/steward/StewardOutcomes.tsx   # 成果段五态投影（Create，Task 1）
src/renderer/src/components/steward/steward-outcome-projection.ts # 纯投影函数（Create，Task 1）
src/main/ipc/steward.ts                                   # 成果段的只读查询（Modify，Task 1）

src/main/steward/ledger/schema.ts                         # v9 表/列/索引（Modify，Task 2）
src/main/steward/ledger/migrate-v8-to-v9.ts               # v9 迁移步骤（Create，Task 2）
src/main/steward/ledger/migration-steps.ts                # 新步骤追加每个 tier 末尾（Modify，Task 2）
src/main/steward/ledger/open-ledger.ts                    # allowMigrate 选项（Modify，Task 2）
src/main/steward/ledger/append-command-evidence.ts        # 窄写 API（Create，Task 5）
src/main/steward/ledger/ledger-transition.ts              # 过渡模式判定 + marker 写屏障（Create，Task 2）
src/main/steward/ledger/store-run-writes.ts               # finishRun 终态 CAS（Modify，Task 4）
src/main/steward/ledger/store-remote-refs.ts              # 随机映射（Create，Task 3）
src/main/steward/router/ruleset-versions.ts               # 可执行规则副本 v1/v2（Create，Task 2）
src/main/steward/router/decision-inputs.ts                # triggerJson/draftJson 记录（Create，Task 2）
src/cli/handlers/steward-verify.ts                        # evidence: written|missing（Modify，Task 5）
src/cli/handlers/steward.ts                               # --verify 版本化规则复算（Modify，Task 2）
src/cli/specs/steward.ts                                  # migrate 子命令（Modify，Task 2）

src/main/steward/lease/steward-lease.ts                   # 租约 CAS + fencing + 心跳（Create，Task 3）
src/main/orcad/orcad-steward.ts                           # orcad 接 steward（Create，Task 3）
src/main/runtime/rpc/steward-read-rpc.ts                  # 只读/控制面 RPC（Create，Task 3）
src/main/runtime/rpc/rpc-method-permission.ts             # 三个新 scope（Modify，Task 3）
src/main/runtime/rpc/rpc-caller-scope.ts                  # 授予矩阵（Modify，Task 3）
src/shared/steward-remote-types.ts                        # StewardRemote* DTO（Create，Task 3）
src/renderer/src/components/steward/StewardRemoteRead.tsx # 桌面经 RPC 读（Create，Task 3）

src/main/steward/watchdog/stop-and-settle.ts              # C-M4-22 四态结算（Create，Task 4）
src/main/steward/watchdog/stall-watchdog.ts               # 停滞终止（Create，Task 4）
src/main/steward/watchdog/progress-watchdog.ts            # 进展看门狗（Create，Task 4）
src/main/steward/router/runner-actions.ts                 # 暂停/过渡/预算统一闸门（Modify，Task 4）

src/main/steward/worktree/per-task-worktree.ts            # 每 task 一棵 worktree（Create，Task 6）

src/main/steward/triggers/trigger-model.ts                # ExternalTrigger / IM 输入（Modify，Task 7）
src/main/steward/triggers/github-adapter.ts               # GitHub 轮询（已完成，第 48 批）
src/main/steward/triggers/im/*.ts                         # 四家 IM（Create，Task 7；见增量计划）
src/main/steward/triggers/schedule-adapter.ts             # 定时 + occurrence 物化（Create，Task 8）

src/main/steward/budget/reservations.ts                   # 预算预占（Create，Task 9）
src/main/steward/updater/update-interrupt.ts              # 升级续跑协议（Create，Task 10）
config/scripts/steward/crash-matrix.mjs                   # update 场景（Modify，Task 10）
```

---

## Task 0: 开工前的事实重采样（必做，半天）

**为什么必须先做**：`facts.md:3` 标的是 `09423b122e`，之后 HEAD 已经移动了十几次，行号与行为都可能漂移。三轮 codex 复核都是**重新查当前源码**得出结论的，我不能再引用旧勘察。

**Files:**

- Modify: `.superpowers/sdd/2026-11-15-steward-m4/facts.md`
- Test: 无（纯勘察，但每条必须有 `文件:行` 证据）

- [ ] **Step 1**: 对设计稿里引用的**每一条** `文件:行` 用当前 HEAD 复核一遍，错的就地改正，并在 `facts.md` 顶部记下「重采样基线 = <sha>、时间」。
- [ ] **Step 2**: 特别复核这 8 条（都是三轮复核的争点）：`open-ledger.ts:107` 的版本拒绝条件、`store-run-writes.ts:216` 的 `finishRun` 无 CAS、`runner.ts:130-139` 的 `decisionInputOf`、`router-actions.ts:21-27` 只查预算、`steward-verify.ts:182` 的两次打开、`rpc-caller-scope.ts:16-23` 的无条件放行、`schema.ts:192-194` 的 dedupeKey 唯一索引、`stall-scan.ts:43` 的 per-task 去重。
- [ ] **Step 3**: 把复核结果写进 `facts.md`，并给设计稿里已被证伪的行号加一句「（v5 已按 <sha> 校正为 …）」。**只改事实，不改裁定。**

**验收**：`facts.md` 里每条引用都能在当前 HEAD 用 `sed -n '<行>p' <文件>` 命中所述内容；有一处不符即未完成。

---

## Task 1: 成果段（纯视图，不依赖任何新进程形态）

**为什么第一段**：让用户立刻看到价值，且它不改账本、不改进程形态，风险最低（C-M4-13）。

**Files:**

- Create: `src/renderer/src/components/steward/steward-outcome-projection.ts`
- Create: `src/renderer/src/components/steward/StewardOutcomes.tsx`
- Modify: `src/main/ipc/steward.ts`（只读查询：把已有 task/run/decision/outcome 与证据投影成成果行）
- Modify: `src/preload/api/steward-bridge.ts`（对应通道）
- Test: `src/renderer/src/components/steward/steward-outcome-projection.test.ts`、`src/main/steward/__m4_outcomes__/outcomes-projection.test.ts`

**Interfaces:**

- Produces:
  ```ts
  type OutcomeRow = {
    projectId: string
    taskId: string
    title: string
    /** 五态之一，判定条件写死在投影函数里，不读 worker 自述 */
    state: 'accepted' | 'awaiting-review' | 'running' | 'retrying' | 'abandoned'
    attempt: number
    /** 全部来自证据：command 事件与改动集合 */
    evidence: { commands: number; filesChanged: number; insertions: number; deletions: number }
    branch: string | null
    prUrl: string | null
  }
  type OutcomesResult = { rows: OutcomeRow[] } | StewardError
  export function projectOutcomes(input: OutcomesInput): OutcomeRow[]
  ```
- Consumes：`listTasks` / `listRuns` / `getOutcome` / `listEvents` 的既有 store 方法（不改它们）。

- [ ] **Step 1: 写失败测试**（投影函数是纯函数，直接测五态）

```ts
it.each([
  { outcomeKind: 'accepted', runState: 'finished', expected: 'accepted' },
  { outcomeKind: null, reportExists: true, evidenceOk: true, expected: 'awaiting-review' },
  { outcomeKind: null, runState: 'running', expected: 'running' },
  { outcomeKind: null, runState: 'failed', attempt: 1, maxAttempts: 2, expected: 'retrying' },
  { outcomeKind: 'failed', attempt: 2, maxAttempts: 2, expected: 'abandoned' }
] as const)('$expected', (row) => {
  expect(projectOutcomes(makeInput(row))[0].state).toBe(row.expected)
})
```

- [ ] **Step 2: 跑测试确认红**：`pnpm vitest run --config config/vitest.config.ts src/renderer/src/components/steward/steward-outcome-projection.test.ts`
- [ ] **Step 3: 实现 `projectOutcomes`**——五态的判定顺序写死为：`outcome==='accepted'` → `accepted`；有 report 且证据通过且无人作答 → `awaiting-review`；run 在飞 → `running`；有失败结论且 `attemptCount <= MAX_ATTEMPTS` → `retrying`；否则 → `abandoned`。**任何状态都不读 worker 的自述文本，只读账本记录的事实。**
- [ ] **Step 4: 跑绿 + 变异**：把 `accepted` 的判定改成「有 report 就算 accepted」→ `awaiting-review` 用例必须变红。用 `cp` 备份、改、跑、`diff` 证明还原。
- [ ] **Step 5: 组件**：`StewardOutcomes` 置于接班会最前、按项目分组；每个项目行内按来源折叠（「GitHub 2 条 · IM 1 条」）；进行中与重试中单独一段、不进成果。
- [ ] **Step 6: IPC + preload + 组件测试**（渲染快照：五态各一行，断言文案与顺序）。
- [ ] **Step 7: 提交**：`feat(steward): M4 成果段（五态纯投影）`

**验收**：五态各有用例；变异能红；「改了什么」的每个数字都能追溯到 `command` 事件或改动集合；`pnpm vitest run` 该目录全绿。

---

## Task 2: 账本 v9 + 迁移过渡态 + 版本化规则复算

**这是全 M4 最重的一段，也是后面每一段的前提。** 三个独立可验收的子块：(a) v9 结构与四处登记；(b) 过渡模式与写屏障；(c) C-M4-24 版本化规则复算。

**Files:**

- Modify: `src/main/steward/ledger/schema.ts`（`LEDGER_SCHEMA_VERSION = 9`、五张新表登记、`steward_projects.autoPausedUntil/autoPausedReason`、`steward_decisions.triggerJson/draftJson/draftDigest`、`steward_lease`、`steward_cursor`/`updatedAt`）
- Create: `src/main/steward/ledger/migrate-v8-to-v9.ts`
- Modify: `src/main/steward/ledger/migration-steps.ts`（新步骤追加到**每个**源版本 tier 末尾）
- Modify: `src/main/steward/ledger/open-ledger.ts`（`allowMigrate: false` 选项）
- Create: `src/main/steward/ledger/ledger-transition.ts`（过渡模式判定 + marker 文件写屏障 + 排空点判定）
- Create: `src/main/steward/router/ruleset-versions.ts`（v1 = M3 末态七条规则的**冻结代码副本**，v2 = 八条）
- Create: `src/main/steward/router/decision-inputs.ts`（`triggerJson`/`draftJson` 的序列化与读取）
- Modify: `src/main/steward/router/runner-records.ts`（写决策时记 `ruleVersion` 真版本 + 三份 JSON）
- Modify: `src/cli/handlers/steward.ts`（`--verify` 版本化规则复算 + `legacy-unverifiable`）
- Modify: `src/cli/specs/steward.ts` + 新增 `src/cli/handlers/steward-migrate.ts`（`orca steward migrate`）
- Test: `src/main/steward/ledger/store-schema-v9.test.ts`、`ledger-transition.test.ts`、`src/main/steward/router/ruleset-versions.test.ts`、`src/cli/handlers/steward-verify-rules.test.ts`

**Interfaces:**

- Produces:

  ```ts
  LEDGER_SCHEMA_VERSION = 9
  // 新表（全部 v9）
  steward_origin_claims(projectId, originKey, decisionId, at)   // PK(projectId, originKey)
  steward_triggers(id, projectId, source, externalId UNIQUE, originKey, summary, state, skipReason, at)
  steward_schedule_occurrences(id, scheduleId, projectId, at, state)  // PK(id), UNIQUE(scheduleId, at)
  steward_lease(id=1, holder, pid, fencing, heartbeatAt)         // 单行
  steward_run_costs(runId UNIQUE, provider, inputTokens, outputTokens, estimatedUsd, source, at)
  steward_budget_reservations(id, projectId, runId UNIQUE, scope, dayKey, estimatedUsd, at, heartbeatAt, settledAt)
  steward_remote_refs(refType, refKey, ref, at)                  // PK(refType,refKey), UNIQUE(refType,ref)
  steward_control_state(key PK, value, at)
  // 新列
  steward_projects += autoPausedUntil INTEGER, autoPausedReason TEXT
  steward_decisions += triggerJson TEXT, draftJson TEXT, draftDigest TEXT

  type TransitionState = { kind: 'steady' } | { kind: 'transitioning'; drained: boolean; reason: string }
  openLedgerTransitioning(file: string): { store: LedgerStore; state: TransitionState }
  transitionMarkerPath(baseDir?: string): string
  // 规则表版本
  type RulesetVersion = 1 | 2
  const RULESET_VERSIONS: Record<RulesetVersion, readonly RouterRuleEntry[]>  // v1/v2 都是独立副本，不共享引用
  const CURRENT_RULESET_VERSION: RulesetVersion = 2
  // --verify
  type VerifyRulesResult =
    | { matched: true }
    | { matched: false; reason: 'content-changed' | 'rule-changed' | 'verdict-changed' | 'rewrite-invalid' }
    | { matched: false; reason: 'legacy-unverifiable' }
  ```

- [ ] **Step 1: v9 结构测试先红**：`store-schema-v9.test.ts` 断言 `LEDGER_SCHEMA_VERSION === 9`、九张新表的列白名单、四处登记齐全（用 `rawUserVersion` 与 `rawTableNames`）、`toMatchObject` 每个新列的 `type/notNull/default`。
- [ ] **Step 2: 实现 v9 迁移**——严格顺序：建表 → 加可空列 → 依赖新列/新表的索引；`steward_cursor`（或三表 `updatedAt`）为存量行回填单调值。跑红→绿。
- [ ] **Step 3: 迁移不变量测试**：`it.each([1..8])` 每个旧版本迁到 v9，断言行数、`handledAt`、`state` 原样，且**旧 codec 仍能读**（用 v8 的列白名单副本读一遍）。
- [ ] **Step 4: 过渡模式**——`ledger-transition.ts`：
  - `openLedgerTransitioning` 用 `allowMigrate:false` 打开；若 `user_version < 9` → `transitioning`。
  - marker 文件路径 `transitionMarkerPath()`；写迁移事务前创建，迁移完成后删除。
  - 排空点三条：(a) 无 in-flight run；(b) 无 `launching/running/recovering` run；(c) 无「非 stalled-claim」pending 决策（`reconcile-unjudged` 标记的那种不算）。
  - 测试：v8 库 → `transitioning`+`drained:false`；有 pending 决策 → false；被标 stalled-claim 的旧占位 → **仍 true**；无 run 无决策 → true。
- [ ] **Step 5: marker 写屏障**——`appendCommandEvidence` 打开时若 marker 存在则返回 `{ written: false, reason: 'migration-in-progress' }`（Task 5 实现该 API 的完整版，这里先定契约并测 marker 判定）。
- [ ] **Step 6: 规则表版本化**——把当前 `ROUTER_RULE_TABLE` 的七条**逐字复制**成 `RULESET_VERSIONS[1]`（不改任何一行语义），再把 M4 的第八条加进 `RULESET_VERSIONS[2]`。**两条铁律**：① v1 副本不许 import 会被后续修改的 helper（要用的常量与纯函数一并复制进来）；② v1 与 v2 不共享对象引用（测试断言 `RULESET_VERSIONS[1] !== RULESET_VERSIONS[2]` 且长度 7/8）。
- [ ] **Step 7: 决策存全输入**——`decision-inputs.ts`：`serializeDecisionInputs({trigger, draft})` → `{triggerJson, draftJson, draftDigest}`；`runner-records.ts` 写决策时带上，并把 `ruleVersion` 从常量改成 `CURRENT_RULESET_VERSION`。
- [ ] **Step 8: `--verify` 规则复算**——`verifyRules(decision)`：`legacy-unverifiable`（缺 triggerJson）→ 按 `ruleVersion` 取规则表 → `evaluate(snapshot, trigger, draft)` → 与记录比对。**改写处理**：若 `produced.actionRewrite` 存在，以改写前结论为比对目标，并单独校验改写合法（deferral 的 budget 条件、escalate 的报告缺失条件）。
- [ ] **Step 9: 验收四条（都要变异）**：
  1. 防回显：把 `rule` 从 `dispatch-task` 改成**合法枚举** `retry-run` → `matched:false` + `rule-changed`。变异：让 `verifyRules` 只比 digest → 用例必须变红。
  2. 输入完整性：同一 snapshot 配 `message` vs `tick` → 结论不同，说明用的是记录里的 trigger。变异：把 trigger 换成当前默认 → 红。
  3. 改写合法性：`admission-deferred` 决策 `matched:true`；抹掉 `actionRewrite` → 红。
  4. 旧行诚实降级：v8 夹具（无 triggerJson）→ `legacy-unverifiable`，**不得** `matched:true`。变异：把 `legacy-unverifiable` 改成 `matched:true` → 红。
- [ ] **Step 10: `orca steward migrate`**——CLI 入口，做「判过渡 → 判排空 → 迁移 → 删 marker」，打印 `migrated: 8->9` 或 `drained: false (原因)`。
- [ ] **Step 11: 提交**：`feat(steward): 账本 v9 + 迁移过渡态 + 版本化规则复算`

**验收**：v1–v8 全部可迁；旧 codec 仍可读 v9 库；过渡模式在 v8 库上**不**查 v9 表；排空点三条都有正反用例；`--verify` 四条验收各配变异；`orca steward migrate` 有端到端用例（临时目录里的真文件）。

---

## Task 3: 守护外壳（orcad 接 steward + 租约 + 只读/控制面 RPC）

**Files:** 见「文件结构」中 Task 3 的五行。
**关键契约**（设计稿 §6.1 / §6.2 / §6.4 / C-M4-18 / C-M4-23）：

- 租约：`UPDATE steward_lease SET holder=?, pid=?, fencing=fencing+1, heartbeatAt=? WHERE fencing=? AND heartbeatAt < ?`；心跳 20s 带 `WHERE holder=? AND fencing=?`，失败即自杀式退出；每次写决策/派发事务带 fencing 校验。
- 三个 scope：`steward-read` / `steward-answer` / `steward-admin`，**互不隐含**，全部进 `RUNTIME_DEVICE_GRANTS`；`RUNTIME_PAIRED_STANDARD` 不动（并在文档与代码注释里写明「只读配对做不到」的原因）。授予矩阵见设计稿 §6.4 的表，必须逐格有用例。
- DTO：`StewardRemote*` 独立类型；`projectId`→`projectRef`、`originKey`→`originRef`、`decisionId`→`decisionRef`，全部走 `steward_remote_refs`；**卡片 `targetId`（`event:<id>`）原样下发**（动作要用）。
- 路径断言按字段与形态（POSIX/Windows/UNC 负控 + 分支名与 URL 正控），**不用** `/[/][A-Za-z]/` 粗正则。
- 桌面**不打开**账本文件：用注入的 `fs.open` 记录器断言全生命周期未打开 `steward-ledger.db*`，并配变异对照。

**验收**：双进程抢租约只有一个成功且旧持有人写入被拒；授予矩阵逐格通过（真实配对持久化后的 caller）；泄漏断言（含负控注入与正控保留）；桌面不打开账本的拦截式断言 + 变异。

---

## Task 4: 看门狗与停滞终止（先把「卡死能停」立起来）

**为什么在 Trigger 之前**：外部事件永远不该跑在一个「卡住也停不下来」的壳上（§13 依据）。

**Files:**

- Create: `src/main/steward/watchdog/stop-and-settle.ts`（C-M4-22 四态结算）
- Create: `src/main/steward/watchdog/stall-watchdog.ts`
- Create: `src/main/steward/watchdog/progress-watchdog.ts`
- Modify: `src/main/steward/ledger/store-run-writes.ts`（`finishRun` 加终态 CAS）
- Modify: `src/main/steward/router/router-runtime.ts`（`createStopRun` 交出 `RuntimeTerminalClose`）
- Modify: `src/main/steward/router/rules.ts`（`provesTheExit` 接受 `'watchdog-terminated'`）
- Modify: `src/main/steward/router/runner-settlement.ts`（`escalationOutcome` 把 watchdog 终止映射 `failed`）
- Modify: `src/main/steward/router/runner-actions.ts`（暂停/过渡/预算统一闸门）
- Test: `watchdog/stop-and-settle.test.ts`、`stall-watchdog.test.ts`、`progress-watchdog.test.ts`、`store-run-writes.test.ts`（追加）、`runner-actions.test.ts`（追加）

**Interfaces:**

```ts
// 1) finishRun 终态 CAS —— 返回值必须能让两个调用方判断谁写成功
finishRun(id, state, endedAt?, event?): { settled: true } | { settled: false; reason: 'not-found' | 'already-settled' }
// SQL: UPDATE steward_runs SET state=?, endedAt=? WHERE id=? AND state IN ('launching','running','recovering')

// 2) C-M4-22 四态结算
type SettleOutcome =
  | { kind: 'settled-failed' }                     // ptyKilled === true
  | { kind: 'still-live'; card: 'stop-unconfirmed' } // ptyStopVerdict === 'live'
  | { kind: 'await-exit'; incarnationId: string }   // unverifiable / 无 verdict
  | { kind: 'already-ended' }                        // createStopRun 既有分支
export function settleWatchdogStop(input): Promise<SettleOutcome>
```

- [ ] **Step 1: `finishRun` CAS 先红**：用例「`finished` 之后再 `failed`」必须得到 `{settled:false, reason:'already-settled'}` 且状态仍是 `finished`、事件只有一条。当前代码会双写成功——先跑出红。
- [ ] **Step 2: 实现 CAS**。跑绿。变异：去掉 `AND state IN (...)` → 用例必须红。
- [ ] **Step 3: `createStopRun` 交出真实结果**：改成返回 `{ close: RuntimeTerminalClose } | { kind: 'already-ended' } | { kind: 'failed' }`；`stop-run` 的 `HumanAction` 按 `close.ptyKilled` 折算旧三态（保持 M3 行为不变，有回归用例）。
- [ ] **Step 4: 四态结算 + 单方写终态**：`settleWatchdogStop` 按设计稿四态；写 `watchdog-terminated` 事件与 `finishRun(...,'failed')` 在**同一事务**；`already-settled` 时只补事件。另：`observeRunExit` 若见到 `watchdog-terminated` 事件，结算为 `failed` 而非 `finished`。
- [ ] **Step 5: 停滞看门狗**（纯时间戳，**不需要任何标记**）：`run.state` 在飞 + 最后一条事件时间（无事件取 `startedAt`）距今 ≥ N+M + 无 `report` → 调 `settleWatchdogStop`。N=120（沿用 M3），M 默认 30，均可配。
- [ ] **Step 6: 进展看门狗**：同一 `command` 连续 ≥3 次非零退出 → 出 `progress-stalled` 卡（不杀）；再过 L 分钟无新事件 → 按 C-M4-22 终止。**不依赖 `changed-files`**（它不存在）。
- [ ] **Step 7: 暂停/过渡/预算统一闸门**——`startAttempt` 内三查：项目暂停（`autoPausedUntil`）、全局暂停（`steward_control_state`）、过渡模式（禁止新派发）。被挡下的 retry 走 `queueRetry` 并出卡。
- [ ] **Step 8: 验收（每条配变异）**：
  - 四态各一例 + 「`live` 时不得出现 `failed`、不得派替补」负向断言。变异：把 `stopped` 一律当死 → `live` 用例红。
  - 同一 task 的**第二次 attempt** 卡住也必须被终止（按 task 去重会漏的那个）。变异：判据换成读 `stall:<taskId>` 卡 → 红。
  - 暂停后 6 条路径（异常退出 retry / 验收拒绝替补 / 看门狗重试 / 排队 retry / 过渡模式 / 手动 retry）都不产生新 run/PTY；恢复后**只派一次**。变异：把闸门只加在 `dispatch-task` 的 `applies` → 异常退出 retry 用例红。
- [ ] **Step 9: 提交**：`feat(steward): M4 看门狗（四态结算 + 停滞/进展 + 统一闸门）`

**验收**：`finishRun` 双写不再可能；四态全覆盖；第二 attempt 可停；六条路径全被暂停拦住且恢复只派一次。

---

## Task 5: 跨版本 verify 的写入契约（窄 API + marker 屏障 + 可见降级）

**Files:**

- Create: `src/main/steward/ledger/append-command-evidence.ts`
- Modify: `src/cli/handlers/steward-verify.ts`（`evidence: written|missing` 行 + 保留子命令退出码）
- Test: `append-command-evidence.test.ts`、`src/cli/handlers/steward-verify.test.ts`（追加）

**Interfaces:**

```ts
/** 只写 steward_events 的 command 行，显式列名，不碰任何 v9 新表/新列。 */
export function appendCommandEvidence(
  dbPath: string,
  input: { runId: string; command: string; exitCode: number; at: number }
):
  | { written: true }
  | { written: false; reason: 'migration-in-progress' | 'schema-too-new' | 'run-unknown' }
```

- [ ] **Step 1: 红**：在 v8 库上 `appendCommandEvidence` 成功且不创建 v9 表；marker 存在时返回 `migration-in-progress`；v9 库上也成功（列名显式，不受新列影响）。
- [ ] **Step 2: 实现**。绿。变异：把它改成用 `openLedger`（要求完整 v9）→ v8 用例红。
- [ ] **Step 3: CLI 降级**：`recordCommand` 失败时 stderr 一行 + 末尾输出机器可读 `evidence: missing (<原因>)`；**退出码仍等于子命令自己的**。成功时输出 `evidence: written`。
- [ ] **Step 4: 验收（两条必须可区分）**：① 子命令 `exit 3` + 证据写成功 → `evidence: written`、退出码 3；② 子命令 `exit 0` + 证据写失败 → `evidence: missing`、退出码 0。变异：把证据状态塞进退出码 → 用例 ① 红。
- [ ] **Step 5: 集成（不是 mock）**：临时目录里起一条 `sleep 2` 的 verify，用 marker 模拟迁移窗口，断言该次 `evidence: missing` 且**不**冒充成功。
- [ ] **Step 6: 提交**：`feat(steward): 跨版本 verify 窄写 API 与可见降级`

**验收**：v8/v9 两种库都能写；marker 生效；两条验收可区分；集成用例通过。

---

## Task 6: per-task worktree

**Files:** Create `src/main/steward/worktree/per-task-worktree.ts`；Modify `router/runner-dispatch.ts`（用 per-task worktree 取代项目 `worktreeId` 作 cwd）。
**契约**：git 项目 → `steward/<taskId 短哈希>`，base = 项目当前分支或用户指定；非 git 项目 → `runs/<taskId>/` + `patches/<taskId>.patch`；完成后**不自动合并**，成果段给分支名与 diff 摘要；放弃时 `worktree remove`。
**验收**：临时 git 仓库里创建/清理 worktree；同一项目两个 task 的 cwd 不同；非 git 项目产出 patch；磁盘水位超阈值只提示不静默删。变异：把 cwd 改回项目 worktreeId → 「两 task cwd 不同」用例红。

---

## Task 7: Trigger 引擎（定时器 → GitHub → IM）

**2026-12-02 调整**：GitHub 部分已完成（第 48 批）；IM 部分按 **`2026-12-02-steward-m4-im-plan-adjustment.md`** 执行。本节以下旧口径（企微仅 `SendOnlyImAdapter`、无 `ImReplyTarget`、messageTs 去重）作废，以设计稿 §5.3/§14 与增量计划为准。

**Files（IM 部分，实际路径）：** `src/main/steward/triggers/im/{im-types,im-credentials,im-deliver,im-rate-gate,im-ingress,im-writeback}.ts`、`src/main/steward/triggers/im/{feishu,slack,wecom,dingtalk}-adapter.ts`、`src/main/steward/triggers/im/wecom-callback.ts`（可选）、`src/shared/steward-settings-types.ts`（`stewardIm`）、`triggers/router-external-rule.ts`（第八条规则进 `RULESET_VERSIONS[2]`）。

**契约要点**（逐条有验收）：

- `RouterRule = 'external-task'`：三处同步（联合、读写校验、`--verify` 复算）。
- 去重键：`gh:<host>:<repo>:<kind>:<number>`（事件级加时间）、`im:<tenant>:<appId>:<source>:<chat>:<thread>`、`sched:<id>`；`steward_origin_claims` CAS 占位，`changes===0` → `merged`。
- 占位释放覆盖六终态（`not-verified` 必须释放、`needs-human` 保留、孤儿可回收）；`retry-once` 与创建 attempt 同事务重新 CAS，占不到就拒绝并出卡。
- 外部正文进草拟器前套 UNTRUSTED 围栏；`draftPlanPrompt` 围栏前移；四条正文（GitHub issue/comment、IM 正文、历史摘要、`redo-output` feedback）统一契约。
- IM 类型分支：`ReceivingImAdapter | SendOnlyImAdapter`；`ImEvent` 带 `ImPrincipal`/`ImChat`/`ImReplyTarget`；白名单为五元组精确匹配；每 chat 限流；`ImEvent.from` 只用平台验证过的身份；入站成功应答必须晚于 `recordTrigger`。
- GitHub 读写分权：写回需单独 fine-grained PAT，未配置则关闭评论并注明。
- **准入闸门（C-M4-21）**：派发前检查 6 项前置能力，缺任一项只入表标 `skipped: prerequisite-missing`。
  **验收**：同对象两事件只产生一个 task；非白名单账号只入表；围栏注入测试；`canReceive=false` 在编译期挡住入站；闸门缺项时不派发；IM 重投不重复入表且 ack 在落账之后。

---

## Task 8: 定时器与 occurrence 物化

**契约**：沿用 automations 的**受限方言**（cron 或 `FREQ/BYHOUR/BYMINUTE/BYDAY`，**四键以外创建时拒绝**）；`parserVersion` 指方言解析器版本，旧解析器以**代码副本**保留；物化未来 30 天到 `steward_schedule_occurrences`；三态 `pinned`/`current`/未答 按设计稿 §5.4。
**验收**：`COUNT=1`/`INTERVAL=2` 创建被拒；`0 9 1 * *` 与 `0 9 4 1,4,7,10 *` 正常；升级后已物化 occurrence 不变；选 `pinned` 后继续滚；未答时滚完出卡停。变异：把未知键改成静默忽略 → 第一例红。

---

## Task 9: 计费三口径与预算预占

**契约**：`steward_run_costs`（runId UNIQUE）+ `steward_budget_reservations`（runId UNIQUE、`scope`、`dayKey`、`heartbeatAt`、`settledAt`）；派发事务内「先全局后项目」两查 + 插入预占；结算 `WHERE settledAt IS NULL` 幂等；孤儿按**心跳**判（3 个周期），回收**计入已用**。
**验收**：并发 5 task 抢 $5 只放行到上限；项目/全局任一越限都不放行；结算两次只生效一次；10 小时长 run 不被回收；真孤儿被回收且计入已用。变异：去掉 `settledAt IS NULL` → 重复结算用例红；把心跳判据换回 6 小时年龄 → 长 run 用例红。

---

## Task 10: 升级续跑协议与验收

**契约**：`update-interrupt` 写在 `pre_quit_cleanup`（早于 `killAllPty`），只记 `runId/attemptId/providerSessionId/cwd`，**不记不重放命令**；boot 读它走 M1 恢复并标注；守护形态走 `serve-update-handoff` 不写该事件；`steward self-healing` 事件；崩溃矩阵扩 `update` 场景。
**验收**：① 守护形态模拟 orcad 退出重启，worker 不掉、无孤立 run；② 窗口形态 `killAllPty` + 重启后 `--resume` 续上并标注「因升级重启，已续跑」；③ 升级卡片在有 in-flight run 时推迟安装（最多 30 分钟）。变异：把 `update-interrupt` 移到 `killAllPty` 之后 → ② 红。

---

## 收尾：定稿与合并

- [ ] 全段完成后跑：`pnpm vitest run --config config/vitest.config.ts src/main/steward src/renderer/src/components/steward src/cli`（只跑这些目录）。
- [ ] 三套 tsc（main/preload/renderer）+ oxlint + oxfmt 各一次。
- [ ] 请 codex 对**代码**做一轮独立复核（`codex exec -s read-only -C /Volumes/Work/code/orca -o <report>`），它看的是可运行的实现，反馈质量比设计稿阶段高。
- [ ] 报告给用户，**等其单独拍板**再 `git merge --ff-only` 到本地 `main`。**不推送、不提 PR。**

---

## 已知的「不做」清单（写进 PR 描述与接班会）

1. **隔离只到 worktree/子目录层**，不承诺容器或低权账号级隔离（C-M4-7）。
2. **凭证对本机同用户进程可见**：被诱导的 worker 可以自读凭证文件直连平台；M4 只保证「管家不发」（B5）。
3. **只读配对做不到**：`RUNTIME_PAIRED_STANDARD` 无条件放行 `workspace` 等；真正的只读设备需要改动所有既有配对客户端（B4）。
4. **旧决策不能复算**：v8 及更早的行缺 `triggerJson`，`--verify` 返回 `legacy-unverifiable`（C-M4-24）。
5. **企微入站支持，但写回有前置**：智能机器人走长连接；`aibot_send_msg` 要求用户先在该会话发过消息，schedule 不满足时 `skipped: no-writeback-channel`；API 回调默认不做。
6. **依赖「机器上有可信 agent」这个信任模型不变**——M3 的边界，M4 不放宽。

# Steward M5「四处看看」实现计划

> **状态（2026-12-24）：已执行完毕并收口。** 第九十四批按 executing-plans 行内执行（提交 `12b75a8..3c055f23`），后续批次 95/96 的评审修复与建议处置说明同见程序级台账 `.superpowers/sdd/2026-11-15-steward-m4/progress.md`；下方复选框按仓库惯例不逐条回勾，以台账与 git 历史为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按冻结的 v0.5 设计稿实现 M5 只读「四处看看」：daily 只读巡查 → 建议进账本 → 连败熔断，全链路不改既有非 look 行为。

**Architecture:** look 是第四个 external source，派发走 ruleset v3（先把 v2 冻结）、强制 restricted/readonly、跑项目自己的工作区；look 身份在 `steward_tasks.source` 列（v14 迁移）；卡片写点在 `writeCard` 单点按 trigger 回退判定豁免、五个直写旁路接入；连败由 look pass 的终局分类器单点维护（幂等闸 + 结算屏障）；10 分钟上限复用 stopAndSettle（`look-timeout` reason + note 覆盖）；建议经 `orca steward suggest` 单事务落 `steward_suggestions`。

**Tech Stack:** TypeScript（Electron 主/渲染）、better-sqlite3 串行写事务、vitest（单 worker）、React、i18next 嵌套 catalog ×11。

**Spec:** `docs/superpowers/specs/2026-12-08-steward-m5-look-around-design.md`（v0.5 冻结；实现时以设计稿的 §4/§5 为准，本计划的每个任务都标注了对应的验收项 A-M5-N）

## Global Constraints

- 新代码零 lint 抑制；changed-quality 九路对新增代码执行：禁 `as`/非空断言/索引 key/effect 同步 props→state（`JSON.parse` 裸调用构造畸形夹具除外）。
- 规则集变更先冻结后改（C-M4-24）：v2 冻结与 v3 改动同批，冻结文件入哈希测试；`ROUTER_RULE_TABLE` 长度保持 8、不新增规则名。
- 迁移只加不删：`LEDGER_SCHEMA_VERSION` 13→14，`UpgradeSource` 1..12 每 tier 末尾追加 `...MIGRATE_V13_TO_V14_STEPS` 并新增 `13:` 条目；漏一个 tier = 该版本文件永久 unreadable。
- look 相关判定一律「run→task.source / 无行回退 trigger.source」三层次（§4.8）；kind 白名单保留 `budget-stop`。
- 既有非 look 路径零改动：所有豁免/收口函数对非 look 恒为既有行为（隔离性测试必须覆盖）。
- i18n 源调用写 `translate('auto.components.steward.steward.…', 'English')`，en 用 `pnpm run sync:localization-catalog` 补齐，11 个 locale 全量翻译；嵌套对象、禁点号键。
- 测试单 worker：`npx vitest run --config config/vitest.config.ts --maxWorkers=1 --no-file-parallelism <files>`；管道会吞退出码，验证时先落日志再取 `$?`。
- 提交信息 Conventional Commits + `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`；docs/台账 `git add -f`（`docs/**` 被 .gitignore）；本地 `main` 快进、**不 push**。
- 设计稿里所有行号均为 2026-12-09 现树行号，实现时以符号名为准、行号漂移属正常。

## Review Focus

五类最可能咬到用户、且没有单个任务的测试天然覆盖的输入/状态（各自在指定任务加测试）：

1. **同一天重复到期**（多次 tick、重启后补跑、手动 retry-once 之后的二次 pass）：只应有一个当日 look run；判别在 Task 9（externalId 唯一键 + due 条件）。
2. **acceptance 慢于一个分类 tick**（真实模型会话最长 120s）：run 已终局、outcome 未落地时不得计失败；判别在 Task 9（结算屏障）。
3. **判定悬挂**（结算中途崩溃，decision 停留 pending）：屏障不得把该 run 永久卡住——按 `STALLED_CLAIM_MINUTES = 10` 年龄放行、恰好计 1；判别在 Task 9。
4. **预算用尽/项目暂停期间的 look**：budget-stop 项目日卡保留、look 无卡无连败、暂停跳过且不消耗当天槽位；判别在 Task 6（卡）与 Task 9（槽位）。
5. **系统卡上的人工 retry-once**：升级 interrupted / 判定滞留 stalled-claim 卡是 `retry-once` 入口，look 重跑必须是 restricted；判别在 Task 4。

---

## File Structure

**新建（主进程）**

- `src/main/steward/router/ruleset-v2-evaluate.ts`、`ruleset-v2-rules.ts`、`ruleset-v2-evaluate-escalation.ts` — v2 冻结副本（Task 1）
- `src/main/steward/look/look-template.ts` — look 的固定 goal/criteria 模板（Task 3）
- `src/main/steward/look/look-identity.ts` — `isLookTask` / `isLookRun`（Task 2）
- `src/main/steward/look/look-schedule.ts` — due/slot 判定纯函数（Task 9）
- `src/main/steward/look/look-pass.ts` — 排程/上限/分类器/过期/note 主循环（Task 9）
- `src/main/steward/ledger/schema-v14-tables.ts`、`migrate-v13-to-v14.ts` — v14 DDL 与迁移步（Task 2）
- `src/main/steward/ledger/store-look-state.ts`、`store-suggestions.ts` — look_state/建议的账本方法与事务（Task 8）
- `src/cli/handlers/steward-suggest.ts` — `orca steward suggest`（Task 10）
- `src/renderer/src/components/steward/steward-look-around-setting.tsx` — 设置区块（Task 11）
- `src/renderer/src/components/steward/steward-suggestions-pane.tsx` — 建议区（Task 11）
- `src/main/ipc/steward-look.ts` — look RPC 注册（Task 11）

**修改（按任务序，逐项在任务内列出）**

- 规则集：`router/ruleset-versions.ts`、`router/evaluate.ts`、`router/rules.ts`、`shared/steward-m3-types.ts`、`router/runner.ts`
- 派发/结算：`router/runner-dispatch.ts`、`router/runner-settlement.ts`、`router/runner-records.ts`、`router/runner-context.ts`（如需）、`router/runner-actions.ts`
- 账本：`ledger/schema.ts`、`ledger/migration-steps.ts`、`ledger/schema-columns.ts`、`ledger/types.ts`、`ledger/rows.ts`、`store.ts`、`store-api.ts`、`store-task-writes.ts`、`store-router-dispatch.ts`、`dispatch/dispatch-task.ts`
- 看门狗/旁路：`watchdog/watchdog-scan.ts`、`watchdog/stop-and-settle.ts`、`watchdog/watchdog-facts.ts`、`watchdog/stall-watchdog.ts`、`watchdog/progress-watchdog.ts`、`dispatch/dispatch-failure.ts`、`ledger/record-launch.ts`
- 装配：`router/router-runtime.ts`、`router/router-runtime-trigger-scans.ts`
- CLI/IPC/UI：`cli/specs/steward.ts`、`cli/steward-handler-group.ts`、`cli/handlers/steward.ts`、`main/ipc/steward.ts`、`preload/api/steward-api.ts`、`preload/api/steward-bridge.ts`、`shared/steward-settings-types.ts`、`shared/steward-view-types.ts`、`renderer/…/steward-budget-setting.tsx`（SettingsPane 组合）、`renderer/…/steward-page-body.tsx`、`StewardPage.tsx`、11 个 locale catalog

---

### Task 1: 冻结 v2、升 CURRENT 到 3

对应 A-M5-1 的隔离性前提。

**Files:**

- Create: `src/main/steward/router/ruleset-v2-evaluate.ts`、`ruleset-v2-rules.ts`、`ruleset-v2-evaluate-escalation.ts`
- Modify: `src/main/steward/router/ruleset-versions.ts`
- Test: `src/main/steward/router/ruleset-versions.test.ts`

**Interfaces:**

- Consumes: 现树 `evaluate.ts`（`ROUTER_RULE_TABLE` + `evaluate`）、`rules.ts` 的谓词函数、`evaluate-escalation.ts`。
- Produces: `RulesetVersion = 1 | 2 | 3`；`CURRENT_RULESET_VERSION = 3`；`RULESET_VERSIONS[2].judge` 指向冻结副本；`judgeV3` = live `evaluate`。

- [ ] **Step 1: 写失败测试**。在 `ruleset-versions.test.ts`：把 `FROZEN_V1_FILES` 模式复制为 `FROZEN_V2_FILES`（三个新文件，先填占位哈希）；断言改为 `CURRENT_RULESET_VERSION === 3`、冻结清单含 1 和 2、`RULESET_V2_TABLE` 长度 8（与 live 表同名同序）。跑测试：新文件不存在 → import 解析失败（红，原因正确）。
- [ ] **Step 2: 机械复制**。`cp` 现树 `evaluate.ts`/`evaluate-escalation.ts` 为 `ruleset-v2-*.ts`；`ruleset-v2-rules.ts` 从 `rules.ts` 复制 `evaluate.ts` 实际用到的谓词函数体（`hasEnded`/`provesTheExit`/`taskOf`/`attemptsRemain`/`budgetReached`/`dispatchPermission`/`reportOf`/`queueRetryAt`/`waitingDeferred`/`overdueDeferred`/`planOf`/`dispatchableDeferred`/`deferredEscalation`/`vetoed`/`startsWork`/`retryWanted`/`retryAttemptOf`/`budgetTally`/`scopeTaskIdOf`/`dispatchIntent`/`canonicalJson`，以 `import type` 方式引用 live 类型）。冻结文件内 import 全部改指 `./ruleset-v2-rules` / `./ruleset-v2-evaluate-escalation`。
- [ ] **Step 3: 改 `ruleset-versions.ts`**。`judgeV2` 改调 `ruleset-v2-evaluate` 的 `evaluateV2`；新增私有 `judgeV3` = live `evaluate`；`RULESET_VERSIONS` 加 `3`；`CURRENT_RULESET_VERSION: RulesetVersion = 3`。
- [ ] **Step 4: 绿 + 哈希**。跑 `ruleset-versions.test.ts`：先让 `FROZEN_V2_FILES` 用真实 sha256 固定；再跑 affected：`router/` 全目录。既有测试里「v1/v2 在无第八规则时相等」的断言如按版本清单遍历需同步。
- [ ] **Step 5: Commit**。`feat(steward): freeze ruleset v2 and bump current to v3 — M5`

### Task 2: 账本 v14（source 列 + 两新表 + getTask + task 行贯通）

对应 A-M5-2/A-M5-3 的身份基础。

**Files:**

- Create: `src/main/steward/ledger/schema-v14-tables.ts`、`migrate-v13-to-v14.ts`、`src/main/steward/look/look-identity.ts`
- Modify: `schema.ts`、`migration-steps.ts`、`schema-columns.ts`、`types.ts`、`rows.ts`、`store.ts`、`store-api.ts`、`store-task-writes.ts`、`store-router-dispatch.ts`、`dispatch/dispatch-task.ts`
- Test: `src/main/steward/ledger/store-schema-v14.test.ts`（照 `store-schema-v13.test.ts` 模式）、`store-task-source.test.ts`

**Interfaces:**

- Consumes: v13 的迁移惯例（DDL 文件 + steps 文件 + 三处注册）。
- Produces:
  - `V14_TABLE_DDL`（`steward_look_state`、`steward_suggestions` + 索引）、`V14_TABLES_ADDED_IN`；
  - `StewardTask.source: string`（`''` 表示非 look）；`TaskCreateInput` 随 Omit 自动带上；
  - `LedgerStore.getTask(id: string): StewardTask | null`；
  - `BeginAttemptRunInput.taskSource?: string`；`DispatchTaskInput.taskSource?: string` 贯通；
  - `LookState`、`SuggestionRow` 类型与两张表的列清单；
  - `src/main/steward/look/look-identity.ts`：`isLookTask(store: Pick<LedgerStore,'getTask'>, taskId: string): boolean`、`isLookRun(store: Pick<LedgerStore,'getRun'|'getTask'>, runId: string): boolean`。

具体 DDL（逐字）：

```sql
CREATE TABLE IF NOT EXISTS steward_look_state (
  projectId TEXT PRIMARY KEY,
  lastLookAt INTEGER,
  failureStreak INTEGER NOT NULL DEFAULT 0,
  pausedAt INTEGER,
  pausedReason TEXT,
  lastClassifiedRunId TEXT,
  updatedAt INTEGER
);
CREATE TABLE IF NOT EXISTS steward_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  runId TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  why TEXT NOT NULL,
  ask TEXT NOT NULL,
  link TEXT,
  status TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  resolvedAt INTEGER,
  updatedAt INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS steward_suggestions_run_key
  ON steward_suggestions (projectId, runId, key);
CREATE INDEX IF NOT EXISTS steward_suggestions_open
  ON steward_suggestions (projectId, key, status, resolvedAt);
```

- [ ] **Step 1: 红测试**。`store-schema-v14.test.ts`：新建库 `PRAGMA user_version = 14`、两表存在、`steward_look_state` 列齐全、`steward_tasks` 有 `source` 列且默认 `''`；`v13→v14` 升级路径（造一个 user_version=13 的库再 open with migrate）后同样断言。`store-task-source.test.ts`：`beginAttemptRun({..., taskSource:'look-around'})` 后 `getTask` 返回 `source==='look-around'`；不带时 `''`；`retry` 路径 attemptCount 递增不动 source。先跑 → 红（类型/方法不存在）。
- [ ] **Step 2: 迁移件**。`schema-v14-tables.ts`（上述 DDL + `V14_TABLES_ADDED_IN = { steward_look_state: 14, steward_suggestions: 14 }`）；`migrate-v13-to-v14.ts`：`MIGRATE_V13_TO_V14_STEPS = [{ sql: V14_TABLE_DDL }, { sql: '', columns: [{ table: 'steward_tasks', column: 'source', type: 'TEXT', notNull: true, default: "''" }] }]`（default 写法照 `columnDefinitionSql` 现行惯例）。
- [ ] **Step 3: 注册三处**。`schema.ts`：import + `...V14_TABLES_ADDED_IN` + `CREATE_LEDGER_SQL` 末尾拼 `${V14_TABLE_DDL}` + `LEDGER_SCHEMA_VERSION = 14` + `steward_tasks` DDL 加 `source TEXT NOT NULL DEFAULT ''`。`migration-steps.ts`：`UpgradeSource` 加 `13`；**每一个 tier 1..12 的数组末尾追加 `...MIGRATE_V13_TO_V14_STEPS`**；新增 `13: MIGRATE_V13_TO_V14_STEPS`。`schema-columns.ts`：`steward_tasks` 数组加 `'source'`；两新表列数组。
- [ ] **Step 4: task 行贯通**。`types.ts` `StewardTask` 加 `source: string`；`rows.ts` `toStewardTask` 映射 `source: String(row.source ?? '')`；两处 task SELECT（`findTaskByGoal`、`listTasks`）列清单加 `source`；`getTask` 新方法（SELECT 同 `listTasks`，`WHERE id = ?`；`store-api.ts` 签名 + 实现类）；`insertTask` SQL 加 `source` 列（`input.source ?? ''`）；`beginAttemptRun` 输入加 `taskSource?: string` 并传入 `insertTask`；`dispatch-task.ts` 把 `DispatchTaskInput.taskSource` 传到 `beginAttemptRun`。
- [ ] **Step 5: 绿 + 回归**。跑两个新测试 + `ledger/` 全目录；`pnpm tc:node`。
- [ ] **Step 6: Commit**。`feat(steward): ledger v14 — task source column, look state and suggestions tables`

### Task 3: look 触发源 + v3 look 分支 + 跳过草拟 + retry 豁免

对应 A-M5-1、A-M5-8（规则层）。

**Files:**

- Create: `src/main/steward/look/look-template.ts`
- Modify: `src/shared/steward-m3-types.ts`、`src/main/steward/router/rules.ts`、`src/main/steward/router/evaluate.ts`、`src/main/steward/router/runner.ts`
- Test: `src/main/steward/router/evaluate-look.test.ts`、`runner.test.ts`（追加）

**Interfaces:**

- Produces:
  - `LOOK_AROUND_SOURCE: 'look-around' = 'look-around'`（shared）；`RouterTrigger` external 分支与 `ExternalTriggerFacts.source` 联合加 `'look-around'`；
  - `look-template.ts`：`LOOK_AROUND_GOAL: string`（固定模板：勘查 git status/log、PR/checks、失败测试线索、worktree 现状；不改文件；至多 3 条建议用 `orca steward suggest` 记录；没有就结束）、`LOOK_AROUND_CRITERIA: readonly string[]`（三条读类证据项）；
  - `isLookAroundTrigger(trigger: RouterTrigger): boolean`（rules.ts 导出）；
  - `evaluate.ts` external-task decide 的 look 分支返回固定 intent：`permission: 'restricted'`、`acceptance: { criteria: [...LOOK_AROUND_CRITERIA], readonly: true }`、`goal: LOOK_AROUND_GOAL`、`taskId: null`；
  - `runner.ts` `draftOf`：external 且 `trigger.source === 'look-around'` → `return null`（不调 `deps.draftPlan`）；
  - `retryWanted`：`taskOf(snapshot)?.source !== 'look-around'` 条件（look task 不满足自动重试）。

- [ ] **Step 1: 红测试**。`evaluate-look.test.ts`：①带 `source:'look-around'` 的 external trigger → verdict `dispatch`、`rule==='external-task'`、`dispatch.permission==='restricted'`、`dispatch.acceptance.readonly===true`、`goal` 等于模板、`taskId===null`；②同 trigger 且 `budgetStopOpen:true` → `budget`（既有 budget-stop 前置不变）；③`originInFlight:true` → `wait`；④非 look external（github）决策逐字段与改前一致（用快照断言 intent 不变）。`runner.test.ts`：look external 的 `draftPlan` 调用计数 0（github 仍 1）；look run-ended + attemptsRemain 场景 → `retry-run` 不出（返回 `wait`），非 look 对照仍出 `retry-run`（注意 `retryWanted` 用 `taskOf(snapshot).source`）。先跑 → 红。
- [ ] **Step 2: 类型与模板**。加 source 联合值、`LOOK_AROUND_SOURCE`、模板文件。
- [ ] **Step 3: 分支实现**。evaluate decide 顶部 `if (trigger.source === 'look-around') return {……固定 intent……}`；draftOf 跳过；retryWanted 加条件。
- [ ] **Step 4: 绿 + 回归**。`evaluate-look` + `router/` 全目录（重点 `ruleset-versions.test.ts` 应仍绿——v2 冻结副本不读新分支）。
- [ ] **Step 5: Commit**。`feat(steward): ruleset v3 look branch, template intent, no draft, no auto retry`

### Task 4: 工作区落点 + planDispatch 权限收口

对应 A-M5-2、A-M5-8（人工入口）、Review Focus 5。

**Files:**

- Modify: `src/main/steward/router/runner-dispatch.ts`
- Test: `src/main/steward/router/runner-dispatch.test.ts`（追加）

**Interfaces:**

- Consumes: `getTask`（Task 2）、`isLookAroundTrigger`。
- Produces: `workspaceOf` 顶部 look 分支返回项目自身 `{ cwd, worktreeId }`（在 `ensureTaskWorkspace` 之前）；`planDispatch` 内 `const permission = task?.source === 'look-around' ? 'restricted' : intent.permission`，input 用该值。

- [ ] **Step 1: 红测试**。①look external 派发 → `deps.dispatch` 收到的 input `cwd === 项目目录`、`worktreeId === 项目 worktreeId`，且 `ensureTaskWorkspace` 依赖（mock）零调用；非 look 对照 → 仍建 per-task 工作区。②构造 retry（`intent.taskId` 是 look task、`intent.permission:'standard'`，模拟 `retry-run` 对 retry-once 的输出）→ dispatch input `permission === 'restricted'`；非 look retry → 保持 `'standard'`。先跑 → 红。
- [ ] **Step 2: 实现两分支**。注意 `workspaceOf` 的 trigger 判定用 `isLookAroundTrigger(ctx.trigger)`；perm 收口在 `planDispatch` 组装 input 处（`permission: intent.permission` 一行改为派生值）。
- [ ] **Step 3: 绿 + 回归**：`runner-dispatch.test.ts` 全文件 + `router/`（retry 相关套件）。
- [ ] **Step 4: Commit**。`feat(steward): look runs in the project workspace; dispatch pins look permission to restricted`

### Task 5: refuse() look 终局 + look 结算释放 origin claim

对应 A-M5-8（refuse）、A-M5-7（claim）。

**Files:**

- Modify: `src/main/steward/router/runner-settlement.ts`、`src/main/steward/ledger/store-api.ts`、`src/main/steward/ledger/store-router-outcomes.ts`（或新方法所在 writer）
- Test: `runner-settlement-look.test.ts`（新）、`store-router-outcomes.test.ts`（追加）

**Interfaces:**

- Produces: `refuse()` 首行分支 `if (judge.task.source === 'look-around')` → 复用既有「attempts 用尽」终局形状（conclude failed outcome、无 retry，卡由 Task 6 豁免）；新增 store 方法 `releaseOriginClaimForRun(runId: string): void`（`runSerializedWrite` 内调 `releaseOriginClaimsOfRun`）；`recordEvidencePassed` 在 look task 时调用该释放。

- [ ] **Step 1: 红测试**。①look run 报告被拒（attemptsRemain 为 true 也一样）→ 无 `startAttempt`（dispatch 零调用）、decision 结论为 failed outcome、无 retry 队列；②非 look 对照：拒绝仍走 retry-run 一次。③look evidence-passed 结算后 `steward_origin_claims` 该 run 无残留（造一条 claim 再走结算）；非 look evidence-passed 仍保留 origin claim（隔离性）。先跑 → 红。
- [ ] **Step 2: 实现**。refuse 分支放在 veto(130)/budget(136)/retry(150) 之前；store 方法；recordEvidencePassed 释放。
- [ ] **Step 3: 绿 + 回归**：settlement 相关套件 + `store-router-outcomes.test.ts` + `router/`。
- [ ] **Step 4: Commit**。`feat(steward): refused look settles failed without retry; look settlement releases its origin claim`

### Task 6: writeCard 豁免（null 返回 + trigger 回退 + kind 白名单）与五个直写旁路

对应 A-M5-6、A-M5-7（主体）、Review Focus 4。

**Files:**

- Create: `src/main/steward/router/look-source.ts`
- Modify: `runner-records.ts`、`runner-settlement.ts`、`runner-actions.ts`、`watchdog/stall-watchdog.ts`、`watchdog/progress-watchdog.ts`、`watchdog/stop-and-settle.ts`（仅直写 interrupted 分支）、`dispatch/dispatch-failure.ts`、`ledger/record-launch.ts`
- Test: `look-card-exemption.test.ts`（新，表驱动）

**Interfaces:**

- Produces:
  - `look-source.ts`：`isLookClaim(claim: ClaimFacts, runId: string | null, taskId: string | null): boolean` —— run→`getRun().taskId`→`isLookTask`；否则 taskId→`isLookTask`；否则 `claim.trigger.kind==='external' && claim.trigger.source==='look-around'`；
  - `writeCard` 返回 `number | null`：`input.kind !== 'budget-stop' && isLookClaim(...)` → `null`；
  - `recordNotVerified`/`recordEscalation`/`failClaim`/`recordMerged` 及 escalate* 系列：card 为 null 时省略 `produced.escalation`；
  - 旁路：stall-watchdog 与 progress-watchdog 扫描顶部 `if (isLookRun(store, run)) continue`；`stop-and-settle` 的 interrupted 直写对 look run 跳过（由 Task 7 的 `card` 参数接管，默认行为不变）；`dispatch-failure.writeLaunchFailedCard` 与 `record-launch` launch-unclaimed 对 look run 返回不写。

- [ ] **Step 1: 红测试**（表驱动，每条一个判别）。①run 有 task.source=look 时 `writeCard` 各 kind 返回 null 且无 project event；`budget-stop` kind 照写（**对照断言既有日卡在**）；②无 run 无 task、trigger 为 look external 的 `failClaim`（模拟预算拒绝）→ 零卡；trigger 为 github 的同样 failClaim → 出 router-error（隔离性）；③成功 look 结算（evidence-passed）→ 账本零 pending project event；④`recordNotVerified`/`recordEscalation` 对 look 的 decision `produced.escalation` 缺席、非 look 在场；⑤stall/progress 扫描遇 look run 零卡（progress-stalled 尤其：构造 look run 的退化进度）；⑥dispatch-failure 与 launch-unclaimed 对 look 不写 launch-failed/无 router-error。先跑 → 红。
- [ ] **Step 2: 实现 helper + writeCard + 调用点**。类型变更由编译器驱动补齐（全仓 `writeCard`/`ctx.card` 消费者）。
- [ ] **Step 3: 绿 + 回归**：新文件 + `watchdog/` + `router/` + `dispatch/` + `ledger/record-launch.test.ts`。
- [ ] **Step 4: Commit**。`feat(steward): look-task card exemption at writeCard and the direct writers`

### Task 7: stop-and-settle 的 look-timeout 扩展

对应 A-M5-5（机制）、A-M5-4（timeout 计数入口）。

**Files:**

- Modify: `watchdog/stop-and-settle.ts`、`watchdog/watchdog-facts.ts`、`watchdog/watchdog-scan.ts`
- Test: `stop-and-settle-look.test.ts`（新）、`watchdog-facts.test.ts`（追加）

**Interfaces:**

- Produces:
  - `StopAndSettleInput.reason: 'silent' | 'no-progress' | 'look-timeout'`；新增 `card?: Omit<ProjectEventInsert,'projectId'|'runId'|'at'> | null`（undefined=默认 interrupted 卡；null=不写卡；对象=覆盖卡）；
  - `interruptCard` 与 `terminateRunForWatchdog` 的 `card` 传递遵循该语义；
  - `watchdogCardKey(kind, runId)` 联合扩 `'look-timeout'` → `look-timeout:<runId>`；
  - `watchdog-facts`：`WatchdogReason` 加 `'look-timeout'`；`reasonOfWatchdogPayload` 显式识别、未知仍回退 `'silent'`；
  - `act()` 的 reason 参数扩 `'look-timeout'`、可选 card 透传（look pass 复用）。

- [ ] **Step 1: 红测试**。①`stopAndSettle` 以 `reason:'look-timeout'` + `card:{kind:'note',...}` 停止 live run → 落 note 卡、payload.reason 可被 `watchdogOf` 读回 `'look-timeout'`；②`card:null` → 零卡且仍写 watchdog 终止记录；③未知 reason 字符串（历史载荷）→ `'silent'`；④既有 'silent'/'no-progress' 行为逐字节不变。先跑 → 红。
- [ ] **Step 2: 实现**：reason 三处收窄点（`stop-and-settle.ts:44`、`watchdog-facts.ts:11,17-24`、`watchdog-scan.ts:64-76`）同步扩。
- [ ] **Step 3: 绿 + 回归**：`watchdog/` 全目录。
- [ ] **Step 4: Commit**。`feat(steward): look-timeout stop path — reason extension and card override`

### Task 8: look_state 与建议的账本方法与事务

对应 A-M5-3（存储层）、A-M5-4（幂等闸）、A-M5-6（暂停复位）。

**Files:**

- Create: `src/main/steward/ledger/store-look-state.ts`、`store-suggestions.ts`
- Modify: `store-api.ts`（接口并入 `LedgerStore`）、`store.ts`（mixin 继承链：`LookStateWriter` 与 `SuggestionWriter` 插入 `RunWriter` 之后）
- Test: `store-look-state.test.ts`、`store-suggestions.test.ts`（新）

**Interfaces:**

- Produces（签名逐字）：
  - `getLookState(projectId: string): LookState | null`
  - `recordLookClassification(input: { projectId: string; runId: string; now: number; failure: boolean }): { outcome: 'counted' | 'cleared' | 'already'; streak: number; paused: boolean }` —— 单事务：读行、`lastClassifiedRunId === runId` → `already`；`failure` → streak+1 并写闸，达 10 设 `pausedAt/pausedReason='consecutive-failures'` 返回 `paused:true`；否则 streak=0 并写闸。
  - `noteLookRun(projectId: string, at: number): void`（`lastLookAt = max(现有, at)`）
  - `clearLookPause(projectId: string, now: number): void`
  - `suggestForRun(input: { taskId: string; runId: string; title: string; why: string; ask: string; link: string | null; now: number }): { written: true; id: number } | { written: false; reason: 'not-look' | 'outcome-settled' | 'limit' | 'duplicate' | 'dismissed-window' | 'invalid' }` —— 单事务（`BEGIN IMMEDIATE`）：source 校验 → `getOutcome(runId)` 为 null → 本轮计数 < 3 → key 归一化（link 优先：host 小写、去尾 `/`、去 `#fragment`；否则 title trim）→ 唯一 `(projectId, runId, key)` → 30 天驳回窗（`status='dismissed' AND key=? AND resolvedAt > ?`）→ 插入 `status='open'`。
  - `listSuggestions(projectId: string): SuggestionRow[]`（status='open'，createdAt DESC）
  - `dismissSuggestion(projectId: string, id: number, now: number): boolean`
  - `markSuggestionStarted(projectId: string, id: number, now: number): string | null`（返回 ask 供 compose 预填）
  - `expireSuggestions(now: number): number`（open 且 `createdAt <= now - 3 天` → expired）
  - 类型 `LookState`、`SuggestionRow` 加进 `ledger/types.ts`。

- [ ] **Step 1: 红测试**。classify：首次 failure → counted 1、同 runId 再调 → already（计数不变）、evidence-passed 路径 cleared 且闸置 runId、第 10 次 → paused:true 且第二次触发 paused 卡条件成立；suggest：非 look 拒、outcome 已定拒、第 4 条拒、同键拒、30 天窗拒（第 31 天放行）、link 归一化等价（`HTTPS://GitHub.com/a/b/` vs `https://github.com/a/b#x` 同键）、并发两事务同键只留一行（唯一索引）、dismiss 后 list 不含、expire 幂等。先跑 → 红。
- [ ] **Step 2: 实现**（沿用 `runSerializedWrite`；writer 类按既有链插入）。
- [ ] **Step 3: 绿 + 回归**：两个新测试 + `ledger/` 全目录。
- [ ] **Step 4: Commit**。`feat(steward): look state and suggestion stores with idempotent classification`

### Task 9: look pass（排程/上限/分类器/过期）与运行时接线

对应 A-M5-4/A-M5-5/A-M5-6 行为、A-M5-9 前半、Review Focus 1/2/3/4。

**Files:**

- Create: `src/main/steward/look/look-schedule.ts`、`src/main/steward/look/look-pass.ts`
- Modify: `router/router-runtime.ts`（或在 `router-runtime-trigger-scans.ts` 旁新增 `startLookScan`）
- Test: `look-schedule.test.ts`、`look-pass.test.ts`

**Interfaces:**

- Produces:
  - `lookDueOf(input: { now: number; enabled: boolean; paused: boolean; pausedAt: number | null; lastLookAt: number | null; inFlight: boolean }): boolean` —— enabled、无任何暂停、`lastLookAt < startOfLocalDay(now)`、无 in-flight。
  - `startLookScan(input: { store: LedgerStore; settings: () => StewardSettings | undefined; now: () => number; awakeSince: (wall: number) => number; stopRun: (runId: string) => Promise<StopAdmission>; submit: (trigger: RouterTrigger) => Promise<unknown> }): () => void`（60s interval）
  - 每 tick 顺序：①项目/全局/ look 暂停 → 跳过（不消耗槽位）；②due → `recordTrigger({ id, source:'look-around', externalId: originKey, originKey: `look:<projectId>:<YYYY-MM-DD>`, …})`，`recorded:true` 才 `submit` external trigger；③in-flight look run（running/recovering）清醒时长（起点 `run.startedAt`、`awakeSince` 记账）> 10min → `act(…, 'look-timeout', …)` + note 卡 `look-timeout:<runId>`；④分类器：终局 look run 且名下无 pending 判定（或判定年龄 ≥ `STALLED_CLAIM_MINUTES`）→ 判事实（evidence-passed→cleared；failed/not-verified→failure；look-timeout 终止→failure；无 outcome 且非豁免类→failure；deferred/合并类→skip）→ `recordLookClassification`；`paused:true` 时写 `note` 卡（`look-paused:<pausedAt>`）；看到今日已有 look run（`startedAt ≥ startOfLocalDay`）→ `noteLookRun`；⑤`expireSuggestions(now)`。
- [ ] **Step 1: 红测试**。`look-schedule.test.ts` 纯函数边界：跨午夜、睡过整天不补、暂停不消耗、in-flight 阻断。`look-pass.test.ts`（假 tick 时钟推进）：①due 一次后再 tick → 不重复 trigger（externalId 唯一）；②**慢 acceptance**：run 终局 + pending 判定 + acceptance 未回 → 不分类（屏障）；acceptance 回 evidence-passed → cleared、streak 0（删屏障变异 → 计 +1 且闸锁死，红）；③**悬挂判定**：pending 10 分钟龄 → 分类 failure 恰好一次（再 tick 不变）；④10min 超时 → look-timeout note + run 停 + 计 1；⑤连续 10 失败 → note 卡 `look-paused:*`、设置显示 paused；⑥项目暂停时 pass 不触发且 lastLookAt 不动；⑦deferred（预算拒绝）日 → 无 run、streak 不动、当日再 tick 仍 dedupe。先跑 → 红。
- [ ] **Step 2: 实现 + 接线**。`router-runtime.ts` 在 `startTriggerScans` 旁启 `startLookScan`（deps 复用 stallTimer 同款 `awakeSince`/`stopRun` adapter 构造）；settings 读取沿用 schedule/github 的 profile 读法。
- [ ] **Step 3: 绿 + 回归**：两个新测试 + `router/` + `watchdog/`。
- [ ] **Step 4: Commit**。`feat(steward): the look pass — daily schedule, awake cap, terminal classifier, expiry`

### Task 10: `orca steward suggest` CLI

对应 A-M5-3（handler 层判别）。

**Files:**

- Create: `src/cli/handlers/steward-suggest.ts`
- Modify: `src/cli/specs/steward.ts`、`src/cli/steward-handler-group.ts`、`src/cli/handlers/steward.ts`
- Test: `src/cli/handlers/steward-suggest.test.ts`

**Interfaces:**

- Consumes: `STEWARD_RUN_ENV`/`STEWARD_TASK_ENV`（`ledger/record-launch.ts:20,23`）、`stewardLedgerPath()`、`openLedgerDatabase(allowMigrate:false)` + `ledgerStoreOn`（照 `steward-verify.ts`）。
- Produces: spec `{ path: ['steward','suggest'], description: … }`；handler `suggestCommand(ctx)`：flags `--title/--why/--ask/--link`；`--json` 拒（exit 2）；缺 `ORCA_STEWARD_RUN` 或账本不存在 → exit 2；调 `store.suggestForRun`（runId 来自 env、taskId 来自 `ORCA_STEWARD_TASK` 或 run 行）；`written:false` 全部映射 exit 2 + 一行 reason 到 stderr；成功 stdout 打印 suggestion id、exit 0。

- [ ] **Step 1: 红测试**。构造临时账本 + look run：成功写入 exit 0；非 look task → exit 2 带 `not-look`；第 4 条 → `limit`；无 env → exit 2；`--json` → exit 2；参数缺失 → `invalid`。先跑 → 红。
- [ ] **Step 2: 实现**（含三处注册）。
- [ ] **Step 3: 绿 + 回归**：新测试 + `cli/` 相关套件。
- [ ] **Step 4: Commit**。`feat(steward): orca steward suggest writes a suggestion in one transaction`

### Task 11: RPC、设置块、建议区与 i18n

对应 A-M5-3（生命周期 UI）、A-M5-6（重新开启）、A-M5-9（UI 面）。

**Files:**

- Create: `src/main/ipc/steward-look.ts`、`renderer/…/steward/steward-look-around-setting.tsx`、`steward-suggestions-pane.tsx`
- Modify: `main/ipc/steward.ts`（注册 `registerStewardLookHandlers`）、`shared/steward-settings-types.ts`、`shared/steward-view-types.ts`、`preload/api/steward-api.ts`、`preload/api/steward-bridge.ts`、`renderer/…/steward-budget-setting.tsx`（SettingsPane 组合）、`steward-page-body.tsx`、`StewardPage.tsx`、11 个 locale catalog
- Test: `steward-look-around-setting.test.tsx`、`steward-suggestions-pane.test.tsx`、`src/main/ipc/steward-look.test.ts`

**Interfaces:**

- Produces:
  - `StewardLookAroundSettings = { enabled?: boolean; cadence?: 'daily' }`（顶层键 `stewardLookAround`，缺席=默认关）；
  - DTO：`StewardSuggestionView = { id; projectId; runId; title; why; ask; link; status: 'open'|'dismissed'|'expired'|'started'; createdAt }`、`StewardLookStatusView = { enabled: boolean; lastLookAt: number | null; failureStreak: number; pausedAt: number | null }`、各 `Result` 联合（`StewardErrorCode` 惯例）；
  - RPC：`steward:listSuggestions`、`steward:dismissSuggestion`、`steward:startSuggestion`（返回 `{ goal }`）、`steward:lookStatus`、`steward:clearLookAroundPause`；preload 同名方法挂 `StewardApi`；
  - 渲染：`StewardLookAroundSetting`（开关、cadence 显示、暂停状态 + 「重新开启」按钮 → clearPause RPC）、`StewardSuggestionsPane`（自重取数 + refreshKey 模式照 `StewardOutcomesPane`；「开始」→ `onStart(goal)` → StewardPage 填 compose、切 briefing）；建议区未读数用 `api.ui` 既有 get/set 键 `stewardSuggestionsSeenAt`；
  - i18n 键（en fallback 逐字）：`settings.look.enabled`、`settings.look.paused`、`settings.look.resume`、`suggestions.title`、`suggestions.empty`、`suggestions.start`、`suggestions.dismiss`、`suggestions.unread` → 11 locale 全译。

- [ ] **Step 1: 红测试**。IPC：五 channel 行为（list 走 store、dismiss 二次拒、start 返回 ask 并置 started、clearPause 清状态）；组件：开关写 `stewardLookAround.enabled`（照 github setting 的 pending/writeSeq 模式）、暂停态显示与恢复按钮调用、建议区渲染与「开始」回调、空态文案。先跑 → 红。
- [ ] **Step 2: 实现主进程与 shared**。
- [ ] **Step 3: 实现渲染层 + i18n**（`sync:localization-catalog` 补 en，再补 11 locale）。
- [ ] **Step 4: 绿 + 回归**：新测试 + `renderer/…/steward/` 全目录 + `pnpm tc:web` + `bun config/scripts/verify-localization-catalogs.mjs`。
- [ ] **Step 5: Commit**。`feat(steward): look-around settings, suggestions pane and RPCs`

### Task 12: eval 旅程 + 验收判别清扫

对应 A-M5-9、A-M5-4 的 eval 面。

**Files:**

- Create: `src/main/steward/eval/look-to-suggestions.eval.test.ts`
- Modify: `src/main/steward/eval/eval-world.test-support.ts`（如需 look 世界构造器：`withLook()` 或直接在旅程文件内装配 `startLookScan`）
- Test: 同上 + 既有 eval 套件回归

**Interfaces:**

- Consumes: `createEvalWorld`（live getters `store`/`dispatched`）、`startLookScan`、Task 3-9 全部机制。
- Produces: 旅程断言 —— ①到期 tick → trigger 记账（`source:'look-around'`，externalId=当日槽）→ dispatch 请求含 restricted/readonly/模板 goal；②假结算 evidence-passed（不经真实 acceptance）→ 零 pending 卡、`look_state.failureStreak===0`、origin claim 释放；③同日再 tick → 零新增 dispatched（externalId dedupe）；④非 look 旅程（既有 im/github/budget 四文件）全绿（隔离性）。

- [ ] **Step 1: 写旅程（先红）**。按 `im-to-dispatch.eval.test.ts` 的排版；断言钉 run 行与 decision（不要只钉 `dispatched`，它是请求）。先跑 → 红。
- [ ] **Step 2: 实现旅程所需的最小 harness 打通**（多半无生产改动；若发现缺口，回填对应任务并记台账）。
- [ ] **Step 3: 绿 + 判别力**。变异：删 externalId 当日键 → ③红；删屏障 → ②红；删 planDispatch 收口 → ①红。cp+sha256 还原。
- [ ] **Step 4: Commit**。`test(steward): look-around eval journey`

### Task 13: 收尾验证与交付

**Files:** 无代码改动。

- [ ] **Step 1: 分层验证**。affected 套件三遍（node / 渲染层 / eval）；`pnpm tc:node` + `pnpm tc:web`；localization 复合门；changed-quality `ORCA_CODE_QUALITY_BASE=<批次起点> node config/scripts/check-changed-code-quality.mjs`；完整 42 步闸门 `node config/scripts/run-lint.mjs --timings`（后台、日志落 /tmp）。
- [ ] **Step 2: 台账**。`.superpowers/sdd/2026-11-15-steward-m4/progress.md` 追加「第九十四批」（含各任务判别力记录与 A-M5-1..9 覆盖表）。
- [ ] **Step 3: 提交 + 快进**。`git add -u` 台账；`git commit`；`git checkout main && git merge --ff-only feat/steward-m4`；回分支。**不 push。**
- [ ] **Step 4: 记忆**。更新 `steward-m5-look-around-design.md`：计划已实现、批次 93、提交号。

---

## Self-Review（成稿时自查记录）

- **Spec coverage**：A-M5-1→T1/T3；A-M5-2→T2/T4；A-M5-3→T2/T8/T10/T11；A-M5-4→T7/T8/T9/T12；A-M5-5→T7/T9；A-M5-6→T6/T8/T9/T11；A-M5-7→T5/T6；A-M5-8→T3/T4/T5；A-M5-9→T12。设计 §6 的改动面每一项都在 File Structure 有落点；「v1 不跨远端」= T11 不登记 remote 白名单（无需任务，T11 明确不做）。
- **Type consistency**：`isLookTask`/`isLookRun`/`isLookClaim`/`isLookAroundTrigger`、`LOOK_AROUND_GOAL`/`LOOK_AROUND_CRITERIA`/`LOOK_AROUND_SOURCE`、`recordLookClassification`/`noteLookRun`/`suggestForRun`/`releaseOriginClaimForRun`、`StopAndSettleInput.card`、`taskSource` 在各任务引用处同名同义。
- **Review Focus**：五条分别落在 T9（1/2/3/4 槽位面）、T6（4 卡面）、T4（5）。

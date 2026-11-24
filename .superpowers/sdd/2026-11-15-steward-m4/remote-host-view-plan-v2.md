# 方案 v2：桌面 steward 远端宿主视图（M4 §6.4 收口）

> 状态：v1 经 codex 复核判「不建议按当前方案直接实施」（4 条问题：派发归属未定、outcomes 跨流游标、
> 项目游标不推进、远端未送达记账用错 ID）。v2 逐条重写，并把复核可接受的 T0 游标修复先行落地。
> 日期：2026-11-24。设计稿冻结，偏差全部记为台账 Ruling。

## 1. 事实前提（已核实）

1. **同 profile 桌面与本地 orcad 不能并存**：`orcad.lock` 互斥（`src/main/orcad/orcad-instance-lock.ts:44,270-277`；
   桌面 `role:'desktop'` 获取 `src/main/startup/desktop-profile-instance-lock.ts:17-31`；orcad
   `src/main/orcad/orcad-lifecycle.ts:140` 无条件获取）。`acquireProfileStateRuntimeAdmission` 允许多 runtime
   并存（`profile-state-access.ts:64-77`），不是互斥源。serve 反方向由 `refuseIfProfileServed` 拒绝
   （`src/cli/runtime/serve-electron-preflight.ts:146-169`）。
   → §6.4 原文「桌面打开时读本机 orcad」不可实现。
2. **桌面无条件 boot 自己的 steward**：`src/main/startup/main-process-ready.ts:48`。桌面本地 router 照常派发
   自己的项目。远端实例是**另一台机器上的另一个管家**，不是同一管家的观察窗。
3. **服务端已完整**：六个 `steward.*` 方法在 `ALL_RPC_METHODS`（`src/main/runtime/rpc/methods/index.ts:123`），
   orcad 启动装真实网关（`src/main/orcad/orcad-steward-lease-life.ts:288-298`）。
4. **拨号基础设施**：`callRuntimeEnvironment(userDataPath, selector, method, params)`（`runtime-environment-transport-routing.ts:47`），
   环境表只含配对码/SSH 托管/WSL/VM（`runtime-environment-store.ts`、`managed-orcad-store.ts`）。
5. **权限缺口**：生产配对 offer 只发 `[]` 或 `['desktop-control']`（`serve-pairing-readiness.ts:29`）；
   `steward-read`/`steward-answer` 从未授予（codex 复核确认其本身不是越权：runtime 配对已持 `workspace`）。
6. **桥缺口**：`installStewardDesktopRpcBridge` 零生产调用（`steward-remote-observer.ts:52`）。
7. **远端投影的三个游标缺陷（codex 复核指出，独立于本方案）**：
   - `cursorOf` 取全表最大 `updatedAt` 而非窗口内最大 → `limit` 截断后永久漏行（`remote-projection.ts:46-54` 调用点
     `:151`/`:201`/`:279`）。**本轮已修**（见 §3 T0）。
   - `remoteOutcomes` 的任务游标来自 `MAX(COALESCE(endedAt, startedAt))`，不是账本单调 `updatedAt`
     （`remote-projection.ts` 的 taskRows SQL）→ 同毫秒/时钟回拨会漏；任务与卡片两条流各自截断后合并。
   - `remoteProjects` 用 `createdAt` 冒充游标（`remote-projection.ts:148`）→ 权限变更、autoPause 改写在
     `updatedAt` 语义下不推进增量。

## 2. 裁定（Ruling）

- **R-VIEWER-1（派发归属，回应 codex 问题 3）**：桌面 Steward 页的远端视图**明确是「另一台机器上的另一个管家」**，
  不是本机管家的观察窗。页面顶部常驻一条：数据源 = 环境名 + 「该实例独立派发；本机管家仍在本机派发」。
  选择远端**不改变**本机任何行为：本机的 composer/settings/本地 ledger 全保留，只把正文换成远端 pane。
  不做「一种管家两种视图」的伪装，因此与 C-M4-5（桌面若持租约则派发）无冲突——桌面持的是自己 profile 的租约，
  远端实例持的是另一台机器的租约，两台机器两个 profile，本来就可以各自派发。
  代价：用户看到两份互不相干的管家数据；UI 必须说清楚，否则会误以为在看同一份。
- **R-VIEWER-2（配对 grants）**：runtime-scope 配对默认授予 `steward-read` + `steward-answer`；
  mobile 仍 `[]`。codex 复核确认不构成权限提升（paired 已有 `workspace`）。
  代价：已配对设备需重新配对才拿到新 grants（UI 明示）。
- **R-VIEWER-3（本轮范围）**：只做远端**读 + decision-pending 卡答题**。远端视图不提供
  composer/settings/项目台账/暂停恢复；不改本机任何写路径。
- **R-VIEWER-4（远端答题未送达的记账，回应 codex 问题）**：`steward:remote:answer` 失败时**不再**
  在本机账本里按 `event:<远程 id>` 写 `answer-undelivered`（远端 id 与本机 id 空间无关，会挂到错误项目）。
  改为：返回 `delivered:false`，由远端 pane **在页面上**显示「未送达」行内提示 + 重试按钮；
  本机账本零写入。既有 `recordUndelivered` 仅保留给「桥已安装但本机形态」——实际上本轮删掉它
  （没有生产安装点，唯一调用者是回答失败分支），把该行为连同测试一起移除，并在台账记录。
- **R-VIEWER-5（不假装共享）**：不做 `steward:changed` 跨环境推送订阅。轮询 5s + `sinceAt`；页面显示
  「每 5 秒刷新」。

## 3. 变更清单

### T0 远端读游标（独立缺陷修复，已部分落地）

- **已完成**：`cursorOf` 改为接收**窗口**而非整表；`remoteProjects` 传 `window`，`remoteDecisions` 传
  `delivered`（只含真正下发的行，跳过无卡决策），`remoteOutcomes` 传 `[...taskWindow, ...cardWindow]`。
  文件 `src/main/steward/remote/remote-projection.ts`。
- **测试**：`remote-projection.test.ts` 新增「窗口截断后第二次读能拿到剩余行」（decisions，3 行 limit 2）。
  变异 mC1：`cursorOf(delivered)` 改回 `cursorOf(rows)` → 该用例红。
- **本轮不做、如实登记**：`remoteOutcomes` 的 task 游标仍来自 run 时间戳、`remoteProjects` 仍用 `createdAt`。
  这两项要改必须动 SQL 与 `steward_projects` 加 `updatedAt` 列（v9 已冻结的表结构），属账本 schema 变更，
  不在本方案；远端 pane 因此按「全量读 + 本地合并」设计（见 T3），不依赖跨轮增量完整。

### T1 配对授予

- `src/main/server/serve-pairing-readiness.ts`：runtime 分支 `grants` 含 `steward-read`、`steward-answer`
  （`grantDesktopControl` 时再加 `desktop-control`）；mobile 分支保持 `[]`。
- 测试：新增 `serve-pairing-readiness.test.ts`（当前无测试文件）用假 `createPairingOffer` 捕获参数，
  断言 runtime offer 的 grants 集合、mobile offer 为空。变异 mP1：去掉两个 steward scope → 红。

### T2 桌面桥（main）

- `src/main/ipc/steward-remote-observer.ts`：
  - 桥接口 `{ call(environmentId, method, params): Promise<RpcResponse> }`（删 `callerScope`/`pairedDeviceId`，
    codex 复核确认远端鉴权由环境记录里的配对令牌完成）。
  - `steward:remote:read` 参数 `{ environmentId, method, params? }`；`steward:remote:answer` 参数
    `{ environmentId, action, targetId, feedback? }`。
  - 结果新增 `reason: 'forbidden' | 'no-steward' | 'unknown-environment'`（分别映射 RPC 错误
    `forbidden`（`rpc-request-admission-prologue.ts:46`）与 `steward_unavailable`）。
  - 删除 `recordUndelivered` 与 `getLedger`/`emitStewardChanged` 依赖（见 R-VIEWER-4）。
- 新文件 `src/main/ipc/steward-desktop-rpc-bridge.ts`：`installDesktopStewardRpcBridge(userDataPath)`，
  `call` 先在 `listEnvironments(userDataPath)` 里校验 id，未命中返回 `unknown-environment`，
  否则 `callRuntimeEnvironment(userDataPath, environmentId, method, params, 8000)`。
  在 `registerStewardHandlers`（`src/main/ipc/steward.ts:61`）调用一次。
- 隔离测试 `steward-desktop-ledger-isolation.test.ts` 的 SOURCES 增加新文件；`steward.ts` 一行不再 import
  `getLedger` 的新增依赖（原本就 import 了 ledger singleton，无从免除；本轮只保证可测）。
- 测试改造 `steward-remote-observer.test.ts`：envId 透传、缺 envId 零调用、三种 reason 映射、
  answer 透传 envId、**正控**：`delivered:false` 时本机账本 appender 零调用（替代原「写入」断言）。

### T3 渲染层

- 新纯模块 `steward-remote-model.ts`：`narrowRemoteSummary`（逐字段收窄）、`mergeRemoteRows`（全量读下的
  稳定合并）、`remoteDecisionActions(stage)`（只 pending 给两个动作）。
- 新组件 `StewardRemotePane.tsx`：一轮并发读 summary/decisions/outcomes（**全量**，不带 sinceAt，规避 T0
  未修的游标语义）；5s 定时重读；渲染数据源横幅（环境名 + 「该实例独立派发」）、计数、
  `budgetBasis === 'run-count'` 复用 §9 注记、decision 列表（两个按钮）、outcome 列表；
  三种 reason 文案；答题失败行内提示 + 重试。
- `StewardPage.tsx`：顶部加数据源 `<select>`（`local` + 环境列表，来自 `useAppStore(s => s.runtimeEnvironments)`）；
  选中环境时正文替换为 `StewardRemotePane`，本机 tab/composer/settings 区隐藏但**本机数据不被清空**
  （切回即恢复）。
- i18n 新键 `auto.components.steward.steward.remote.*`（`--fix` 补齐）。
- 测试：`steward-remote-model.test.ts`；`StewardRemotePane.test.tsx`（假 timers 断言 5s 重读、三种 reason 文案、
  答题成功触发重读、失败显示重试）；`StewardPage.test.tsx` 增「有环境时出现选择器 / 切远端换正文 / 切回恢复」，
  变异 mU3：远端分支仍渲染本机 tablist → 红。

### T4 文档

- 台账第二十批：R-VIEWER-1..5、T0 的 codex 复核引用、变异矩阵、验证结果、未做项（outcomes/projects 游标、
  `steward.control`、推送订阅、数据源持久化）。

## 4. 验证口径

- 定向：`npx vitest run --config config/vitest.config.ts <改动测试>`；段回归 `src/main/ipc`、`src/main/server`、
  `src/main/steward/remote`、`src/renderer/src/components/steward`。
- typecheck 两套 noEmit；oxlint 改动文件；oxfmt；`verify-localization-catalog.mjs`。
- 变异：mC1（T0）、mP1（grants）、mR2（桥忽略 envId）、mR3（forbidden→unreachable）、mR4（远端 answer 失败写本机）。
- 仓规：不为文案加测试；文件行数预算 300/400/800。

## 5. 仍存在的边界（如实登记）

- 远端视图是**另一台机器的管家**：两台各自派发、各自记账；本机行为不因选择而变化（R-VIEWER-1）。
- 只读 + decision-pending 答题；其余卡片、项目台账、控制面、composer/settings 不可用。
- 轮询 5s、全量读；远端行数超过响应上限时只显示前 N 行（summary 计数会显示总量，UI 注明「显示前 N 行」）。
- 已配对设备需重新配对才有新 grants。
- `recordUndelivered` 的本地记账被移除：远端答题失败只体现在页面，不落本机账本。

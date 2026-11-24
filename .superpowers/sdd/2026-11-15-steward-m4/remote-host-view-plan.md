# 方案：桌面 steward 远端宿主视图（M4 §6.4 收口）

> 状态：待 codex 复核。作者：主会话。日期：2026-11-24。
> 起因：台账第十八/十九批登记的「桌面 viewer RPC 桥无生产安装点」，以及第十九批核实的设计前提冲突。

## 1. 事实前提（已核实，逐条有源码出处）

1. **同 profile 上桌面与本地 orcad 不能并存**：真正互斥的是 `orcad.lock`
   （`src/main/orcad/orcad-instance-lock.ts:44,270-277`）——桌面以 `role:'desktop'` 获取
   （`src/main/startup/desktop-profile-instance-lock.ts:17-31`），orcad 启动时无条件获取
   （`src/main/orcad/orcad-lifecycle.ts:140`），持有者报 `orcad_instance_lock_held`
   （用户可见 “already owns the data root …”，桌面 preflight 弹框并 exit 3，
   `main-process-preflight.ts:258-262` + `main-process-preflight-failure.ts`）。
   `acquireProfileStateRuntimeAdmission` 本身**允许多个 runtime 并存**（参与者目录，
   `profile-state-access.ts:64-77`、`profile-state-access-owner.ts:250-279`；测试
   `profile-state-access.test.ts:78-90`），与 maintenance 互斥——所以桌面或 orcad 各自单跑都会成功，
   只是二者不能同 profile 同时持锁。serve 侧反方向由 `refuseIfProfileServed` 拒绝
   （`src/cli/runtime/serve-electron-preflight.ts:146-169`，exit 3，`runtime_serve_already_running`）。
   bypass/skip 开关只跳过 Electron 单实例锁与桌面 orcad.lock（`single-instance-lock.ts:30-59`），
   且 E2E 用的是隔离 userData（等于换 profile）。
   → 设计稿 §6.4「桌面打开时读本机 orcad」**不可能实现**。
2. **桌面总是自己 boot steward**：`src/main/startup/main-process-ready.ts:48` 无条件调用
   `bootStewardLedgerAndRouter`（失败只记日志）。所以「桌面没有本地账本」不能作为 viewer 判定条件。
3. **服务端已完整**：六个 `steward.*` RPC 方法在 `ALL_RPC_METHODS`（`src/main/runtime/rpc/methods/index.ts:123`），
   桌面与 orcad 两侧 RPC 服务器都注册；orcad 启动时装真实网关
   （`src/main/orcad/orcad-steward-lease-life.ts:288-298`，`createStewardRemoteGateway`）。
4. **桌面拨号基础设施完整**：`callRuntimeEnvironment(userDataPath, selector, method, params)` 面向
   已配对环境（`src/main/ipc/runtime-environments/runtime-environment-transport-routing.ts:47`）；
   环境表含 SSH 托管 orcad、WSL、ephemeral VM（`runtime-environment-store.ts`、`addManagedOrcadEnvironment`）。
   纯 loopback 自配对被明确拒绝（`runtime-environment-pairing-verification.ts:52-57`）。
5. **缺口 1（权限）**：生产配对 offer 只发 `[]` 或 `['desktop-control']`
   （`src/main/server/serve-pairing-readiness.ts:29`），`steward-read`/`steward-answer` 从未被授予，
   任何客户端调 `steward.read.*` 都会被 `forbidden` 拒绝。
6. **缺口 2（桥）**：`installStewardDesktopRpcBridge` 零生产调用；`bridge === null` 时
   `readOnce` 恒 `unreachable`。桥的现接口 `call(method, params, {callerScope, pairedDeviceId})`
   没有「拨哪个环境」的参数，与 `callRuntimeEnvironment` 的必需 `selector` 不匹配。
7. **缺口 3（UI）**：`StewardRemoteRead` 零生产引用；`StewardPage` 只有本地读路径；
   `remoteAnswer` 零 renderer 调用者。
8. **远端 DTO 不覆盖完整页面**：summary/projects/decisions/outcomes 都是聚合投影；
   decisions 只含**有 `decision-pending` 卡**的决策（`remote-projection.ts:176-179`），
   `targetId` 已下发，足以回答「批准一次/驳回」。其它卡片种类远端不可答。

## 2. 裁定（Ruling，记入台账）

- **R-VIEWER-1**：§6.4 的「桌面读 orcad 账本」改为**桌面读已配对环境的 orcad 账本**（唯一可实现的形态）。
  桌面自己的 steward 保持现状（本机 owner）；Steward 页新增「数据源」选择：`本机`（默认）+
  每个已配对环境。选远端时整页换成远端视图，本地写操作（composer/settings/本地答题）隐藏。
  代价：本地 steward 与远端 steward 是两个独立实例、两份账本；页面必须显式标注数据源。
- **R-VIEWER-2**：orcad 的 runtime-scope 配对 offer 默认授予 `steward-read` + `steward-answer`
  （不含 `steward-admin`）；mobile-scope 仍为 `[]`（手机方法白名单不含 steward）。
  依据：任何 runtime 配对客户端已持 `workspace`（以本机用户身份执行命令），
  `steward-read`/`-answer` 不扩大其已有权限；设计 C-M4-18 要求这两个 scope 在配对时授予。
  代价：已配对设备不会自动获得新 grants，需重新配对（失败时 UI 明说「需要重新配对授权」）。
- **R-VIEWER-3**：本轮只做**读 + 卡片答题**（decision-pending 的 approve/reject）。
  `steward.control`（暂停/恢复）、其它卡片种类、`steward:changed` 式推送订阅不在本轮。
  代价：远端视图看不到项目台账详情与历史；刷新靠 5s 轮询 + `sinceAt` 增量（依赖 T0 的游标修复）。
- **R-VIEWER-4**：远端「当前环境」不做配对核对以外的信任假设：`callRuntimeEnvironment` 用环境记录里的
  配对令牌与公钥（`getPreferredPairedRuntimeConnection` → `deviceToken`/`publicKeyB64`/`pairedDeviceId`，
  `shared/remote-runtime/host-catalog/runtime-environments.ts:290-300`），桌面本地 `callerScope` 不参与——
  它描述的是「本机进程是谁」，与远端鉴权的设备身份无关。

## 3. 变更清单

### T0 修复远端读游标（前置缺陷，不是本轮新引入）

`src/main/steward/remote/remote-projection.ts` 的 `cursorOf(rows, since)` 取的是**全表**最大
`updatedAt`，而 `rowsAfter` 只返回窗口内前 `limit` 行（`:33-43`、`:46-54`）：表内行数超过 limit 时，
客户端的游标会跳过未被返回的行，之后永远读不到。本方案的增量轮询直接依赖该语义，必须先修。

- 改为「游标 = 本次返回窗口内最大的 `updatedAt`」（窗口为空则原样返回 `sinceAt`），
  四个投影（projects/decisions/outcomes）统一；`remoteSummary` 仍读 `steward_cursor` 当前值。
- `updatedAt` 是账本单调计数器（`ledger/ledger-cursor.ts:20-24` `nextUpdatedAt`，每个写入 +1），
  不存在同毫秒并列，窗口内排序稳定。
- 测试（`remote-projection.test.ts` 补）：「行数超过 limit 时，第二次带游标读到剩余行」——
  变异：`cursorOf` 改回全表最大值 → 该用例红。

### T1 配对授予（orcad 侧）

- 文件：`src/main/server/serve-pairing-readiness.ts`
- `grants` 改为：
  - mobile：`[]`（不变）
  - runtime：`[...(grantDesktopControl ? ['desktop-control'] : []), 'steward-read', 'steward-answer']`
- 测试：现有 readiness/callers 测试补断言（runtime offer 含三/两 scope；mobile 为空）。
- 影响面：`orca serve`、orcad、SSH 托管部署、WSL 都走这一个构造函数。

### T2 桌面桥（main）

- `src/main/ipc/steward-remote-observer.ts`
  - 桥接口改为 `{ call(environmentId: string, method: string, params: unknown): Promise<RpcResponse> }`
    （删 `callerScope`/`pairedDeviceId`：远端身份由环境记录里的配对令牌证明，本地 callerScope 不参与）。
  - `steward:remote:read` 参数 `{ environmentId, method, params }`；`steward:remote:answer` 参数
    `{ environmentId, action, targetId, feedback? }`（`decisionId` 仍然拒收）。
  - 通道结果扩展：`{ reachable: false; reason: 'unreachable' | 'forbidden' | 'no-steward' | 'unknown-environment' }`。
    `forbidden`/`no-steward` 由 `response.error.code`（`forbidden` / `steward_unavailable`）映射。
  - 白名单 `READ_METHODS` 不变。
- 新文件 `src/main/ipc/steward-desktop-rpc-bridge.ts`：
  ```ts
  export function installDesktopStewardRpcBridge(userDataPath: string): void
  ```
  - `call` 用 `listEnvironments(userDataPath)` 校验 `environmentId` 在表中（不在 → 抛/返回
    `unknown-environment`，不拨号），再 `callRuntimeEnvironment(userDataPath, environmentId, method, params, 8000)`。
  - 在 `registerStewardHandlers`（`src/main/ipc/steward.ts`）里调一次。
- 隔离测试：`steward-desktop-ledger-isolation.test.ts` 的 `DESKTOP_OBSERVER_SOURCES`
  增加新文件；断言仍不 import ledger opener / SQLite 值导入。
- 测试（`steward-remote-observer.test.ts` 改造 + 新文件用例）：
  - read 把 environmentId 透传给桥；缺 environmentId → `unreachable`，桥零调用；
  - `forbidden` / `steward_unavailable` 映射到新 reason；
  - answer 透传 environmentId；`delivered:false` 仍写 `answer-undelivered`（正控不变）。

### T3 渲染层远端视图

- 新纯模块 `src/renderer/src/components/steward/steward-remote-model.ts`：
  - `narrowRemoteSummary(value: unknown): StewardRemoteSummary | null`（逐字段收窄，脏值 → null）
  - `mergeRemoteRows<T>(prev: T[], rows: T[], keyOf: (row: T) => string): T[]`（按 key 合并、保持稳定顺序）
  - `remoteDecisionAction(stage: 'pending' | 'applied'): 'approve-dispatch-once' | 'reject-dispatch' | null`
- 新组件 `src/renderer/src/components/steward/StewardRemotePane.tsx`：
  - props `{ environmentId: string; environmentName: string }`
  - 读：`window.api.steward.remoteRead({ environmentId, method, params: { sinceAt } })` 三次
    （summary/decisions/outcomes），保留游标，5s 轮询（`setInterval`，卸载清理）。
  - 渲染：数据源横幅（环境名 + 连接态）；计数（projects/openRuns/pendingDecisions/pendingCards）；
    `budgetBasis === 'run-count'` 时复用 §9 常驻注记；decisions 列表（rule/reason/at + 两个按钮）；
    outcomes 列表（label/state/at）。
  - 错误：`forbidden` → 「该实例未授予读权限，请重新配对」；`no-steward` → 「该实例没有管家」；
    `unreachable` → 「管家实例不可达」；答题失败 → 行内 `role="alert"`；`delivered:false` →
    「未送达，已记录，可稍后重试」。
  - 答题：`window.api.steward.remoteAnswer({ environmentId, action, targetId })`，成功后触发一次立即重读。
- `src/renderer/src/components/steward/StewardPage.tsx`：
  - `const environments = useAppStore((s) => s.runtimeEnvironments)`；
  - 新状态 `remoteSource: string | null`（null = 本机）；
  - header 增加 `<select>`（仅当 `environments.length > 0`），值 = `local` | environment id；
  - `remoteSource !== null` 时：隐藏 tablist/composer/settings，body 只渲染 `StewardRemotePane`；
    statusLine 显示「数据源：<name>」。
  - 其余本地逻辑保持不变。
- i18n：新键 `auto.components.steward.steward.remote.*`（用 `verify-localization-catalog.mjs --fix` 补）。
- 测试：
  - `steward-remote-model.test.ts`：脏 summary → null；合并去重保序；action 只对 pending 返回。
  - `StewardRemotePane.test.tsx`：mock `window.api.steward.remoteRead/remoteAnswer`，fake timers
    验证轮询增量（第二次带 sinceAt）、三种 reason 的文案分支（断言 DOM 标记，不逐字断言文案）、
    答题成功后重读。
  - `StewardPage.test.tsx`：存在环境时出现数据源选择；切到远端后 composer 消失、`StewardRemotePane` 出现；
    切回本机恢复。harness 的 `window.api` 补 `runtimeEnvironments.list`（若走 store 则补 store mock）。

### T4 文档

- 台账第二十批：Ruling、变异矩阵、验证命令与结果、未做项。
- 记忆：更新 `steward-desktop-viewer-bridge-gap` 为「已按 A 方案落地」并记事实。
- 设计稿不动（冻结）；偏差写在台账。

## 4. 测试与验证口径

- 定向：`npx vitest run --config config/vitest.config.ts <每个改动的测试文件>`；
  段回归：`src/main/ipc`、`src/main/server`、`src/renderer/src/components/steward`。
- typecheck：`node node_modules/typescript/bin/tsc --noEmit -p config/tsconfig.node.json --composite false`
  与 `--noEmit -p config/tsconfig.tc.web.json --composite false`。
- oxlint（改动文件）、oxfmt、`verify-localization-catalog.mjs`。
- 变异（至少）：
  - mR1 配对 grants 去掉 `steward-read` → T1 用例红；
  - mR2 bridge 忽略 environmentId（恒用第一个环境）→ T2 用例红；
  - mR3 `readOnce` 把 `forbidden` 归到 `unreachable` → T2 用例红；
  - mR4 轮询第二次不带 sinceAt → T3 用例红；
  - mR5 远端分支仍渲染本地 composer → T3 页面用例红。

## 5. 已知边界（如实登记）

- 旧配对设备无新 grants → `forbidden` 文案引导重新配对；不自动升级设备权限。
- 远端 decisions 仅覆盖 `decision-pending` 卡；stalled/router-error 等不可远端答题。
- 无推送订阅，5s 轮询；桌面关闭/环境离线时显示不可达。
- 数据源选择不持久化（重开页面回本机）。
- `steward.control` 仍未接桌面通道。

## 6. 需要 codex 重点审的点

1. `steward-read`/`steward-answer` 默认授予 runtime 配对是否越权（对照 `RUNTIME_PAIRED_STANDARD` 与设计 C-M4-18 的「只读配对做不到」口径）。
2. 桥删掉 `callerScope`/`pairedDeviceId` 是否会破坏「owner 进程不经 RPC」的口径，或留下身份混淆面。
3. 渲染层以「数据源选择」而非「无本地账本」判定 viewer，是否与设计 §6.4/C-M4-5 冲突（本地 router 仍在派发）。
4. 5s 轮询 + sinceAt 合并是否会漏行（`updatedAt` 游标语义、limit 窗口、卡在 handled 后改写）。
5. 隔离测试扩展后是否仍能证明「桌面不打开账本」。
6. 是否有更小的实现能达成同一验收（例如只读不答题）。

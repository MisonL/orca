# Steward M4 事实勘察（2026-11-15，只读）

来源：勘察子代理对 `/Volumes/Work/code/orca`（main @ `09423b122e`）的只读检索。每条先结论后证据，路径均相对仓库根。

> **重采样记录（Task 0，2026-11-15）**：重新采样基线 = **`07bc0c98da`**。原勘察基线 `09423b122e` 已落后十余次提交，设计稿 v2→v5 期间的行号需要复核。
>
> **结果：设计稿里 85 条 `文件:行` 引用，行号全部仍在文件范围内；8 条关键争点逐条重核，结论全部不变。** 唯一需注意的是若干裸文件名（`store.ts` / `steward.ts` / `runner.ts` / `types.ts` / `steward-view-types.ts` / `runtime-terminal-contracts.ts`）在全仓有同名文件，引用时须带目录——已在下面「重采样核对表」里写明全路径。
>
> ### 重采样核对表（Task 0 输出）
>
> | 事实                                       | 当前证据（`07bc0c98da`）                                                                                                                                                                                  | 与设计稿一致？                 |
> | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
> | 账本版本拒绝条件                           | `src/main/steward/ledger/open-ledger.ts:107`：`if (version !== LEDGER_SCHEMA_VERSION && !(version in MIGRATION_STEPS)) throw`                                                                             | ✅                             |
> | 现行 schema 版本                           | `src/main/steward/ledger/schema.ts:3`：`LEDGER_SCHEMA_VERSION = 8`                                                                                                                                        | ✅                             |
> | `finishRun` **无终态 CAS**                 | `src/main/steward/ledger/store-run-writes.ts:216-224`：SQL 为 `UPDATE steward_runs SET state=?, endedAt=? WHERE id=?`，`changes===0` 只判「run 不存在」                                                   | ✅（M4 必须加状态条件）        |
> | 决策输入丢了 trigger/draft                 | `src/main/steward/router/runner.ts:130-139`：`decisionInputOf` 只返回 `{message, runIds, taskIds}`                                                                                                        | ✅（C-M4-24 的根因）           |
> | 动作侧只查预算                             | `src/main/steward/router/runner-actions.ts:21-31`：`case 'retry'` 只 `budgetReached(...)`，无暂停/过渡检查                                                                                                | ✅（V4-B2 的根因）             |
> | verify 两次打开账本                        | `src/cli/handlers/steward-verify.ts:182` `verifyRun(...)` → `:186` `runCommand` → `:187` `recordCommand`                                                                                                  | ✅                             |
> | 配对标准权限**无条件**放行                 | `src/main/runtime/rpc/rpc-caller-scope.ts:16-23` `RUNTIME_PAIRED_STANDARD` 含 `workspace/settings-write/accounts-admin/skills-admin/host-admin/device-self`；`:36-56` 对这些**不看 grants** 直接返回 null | ✅（「只读配对做不到」的根因） |
> | `dedupeKey` 唯一约束                       | `src/main/steward/ledger/schema.ts:192-194`：`CREATE UNIQUE INDEX … ON steward_project_events (projectId, dedupeKey) WHERE dedupeKey IS NOT NULL`                                                         | ✅（每 key 只写一次）          |
> | 停滞卡按 **task** 去重                     | `src/main/steward/router/stall-scan.ts:43`：`dedupeKey: \`stall:${run.taskId}\``                                                                                                                          | ✅（第二 attempt 拿不到判据）  |
> | `StewardEvent.kind` **无** `changed-files` | `src/main/steward/ledger/types.ts:89-106`：只有 `started/prompt/tool/report/human-input/finished/failed/recovery/archived/human-action/command/evidence-bypass`                                           | ✅（NSF-5 成立）               |
> | `RuntimeTerminalClose` 可表示「没杀掉」    | `src/shared/runtime-terminal-contracts.ts:302-311`：`ptyKilled: boolean` + `ptyStopVerdict?: 'live' \| 'unverifiable'`                                                                                    | ✅（NB-1 成立）                |
> | `StewardHumanActionArgs` 的必填/可选项     | `src/shared/steward-view-types.ts:249-255`：`targetId` 必填、`decisionId?` 可选                                                                                                                           | ✅（NSF-3 成立）               |
> | 账本文件名                                 | `src/main/steward/ledger/store.ts:294`：`LEDGER_FILE_NAME = 'steward-ledger.db'`                                                                                                                          | ✅（B6 成立）                  |
> | `verifyDecision` 只比摘要                  | `src/cli/handlers/steward.ts:229` 起 → `verifySnapshot`（`steward-decision-format.ts:48-59`）只比 `snapshotDigest`                                                                                        | ✅（B7 成立）                  |
> | automations 的 tick 间隔                   | `src/main/automations/service.ts:45`：`DEFAULT_TICK_MS = 60 * 1000`                                                                                                                                       | ✅                             |
>
> **未重采样的部分**：IM 四家（飞书/Slack/企微/钉钉）与 GitHub 的真实租户行为、Windows 路径形态、真实升级安装 —— 这些本来就不在仓库里，仍按设计稿的「待核」处理，由实现期验证。

## 1. `orca serve` 形态：headless 运行时，不跑 steward

- 命令：`src/cli/specs/serve.ts:5-45`，处理函数 `src/cli/handlers/core.ts:86-145` → `serveOrcaApp`（`src/cli/runtime/launch.ts:129-201`）。默认走 `orcad` 常驻进程（`serveWithOrcad`），退化到 Electron `--serve`（`:229`）。
- 常驻能力：`--supervise`（崩溃按递增延迟重启，unit 由 `src/cli/runtime/serve-service-unit.ts` 生成 launchd/systemd）、`serve-update-handoff`、配对、VM recipe。
- **steward 不在 serve 形态运行**：`src/main/orcad/`、`src/main/server/` 下 grep `steward` 无命中；`src/main/orcad/orcad-entry.ts:83-151` 只启动 runtime/RPC/headless PTY/automations/push。steward boot 只在桌面路径：`src/main/startup/main-process-ready.ts:48`。

## 2. daemon 与 orcad：daemon 独立且跨主进程存活，托管的是 PTY

- daemon 是 detach 的独立进程：`src/main/daemon/daemon-launched-child-spawn.ts:104-108`（`detached: true`）、`daemon-launched-child.ts:201`。
- 跨应用版本存活：`src/main/daemon/daemon-history-replay-pty.ts:7`、`src/main/orcad/orcad-daemon-supervision.ts:1`；陈旧性检查 `daemon-bundle-staleness.ts:13 isDaemonStaleForCurrentBundle`（`daemon-provider-state.ts:67`）。
- `disconnectDaemon`（只断开，保留热会话）vs `shutdownDaemon`（真杀）：`src/main/daemon/daemon-provider-state.ts:104-118`；退出时 `src/main/startup/main-process-quit.ts:266` 正常退出走 disconnect，仅 dev-parent 关停走 shutdown。
- headless 形态的 daemon 必须跨登录会话存活：`src/main/daemon/daemon-entry.ts:37`（`loginSessionWatch` 只给 GUI 派生）。

## 3. 自动更新：强制 kill PTY，当前应对是「等下次 boot 恢复」

- `quitAndInstall`：`src/main/updater/updater-service.ts:62-68`。
- `local_pty_kill_all`：`src/main/updater/lifecycle/updater-install-execution.ts:180-181`，实现 `updater-installer-session-release.ts:5-12`（`killAllPty()`）。
- 退出看门狗：`src/main/updater/update-install-exit-watchdog.ts:7-26`（20s 未退出则 `app.exit(0)`）。
- steward 的既有应对：`src/main/steward/run-lifecycle.ts:43-46` —— 信号杀保持 in-flight，等下次 boot 判活。
- **没有「新进程接管旧 agent 会话」的通用路径**：agent-session-journal 的 epoch 仅会话内上下文重建（`journal-epoch-controller.ts:16-43`，原因枚举不含更新）；`serve-update-handoff.ts:32` 只重启 orcad 自身。

## 4. worktree：有完整创建 API，无 per-task 策略

- `addWorktree(repoPath, worktreePath, branch, baseBranch?, …)`：`src/main/git/worktrees/creation/worktree-add.ts:191-198`；带 base 解析的完整创建 `src/main/runtime/runtime-local-git-worktree-create.ts:76-100`。
- Provider 契约：`src/main/providers/git-provider-contract.ts:99-106`；CLI `orca worktree create --name --base-branch --branch`（`src/cli/specs/core.ts:67-71`）。
- 删除/清理：`worktree-removal.ts:31`、`worktree-prune-guard.ts:22`、`runtime/worktree-teardown.ts`。
- steward 现状：`src/main/steward/router/runner-dispatch.ts:147-150` 直接用项目 `worktreeId` 作 cwd，不创建 worktree。

## 5. token / 成本：数据已有，steward 账本里没有

- 遥测 schema `src/shared/telemetry-agent-token-usage-schema.ts:5-21`（claude/codex/opencode，input/output/cached/cache_write），上报器 `src/main/usage/agent-token-usage-reporter.ts:19-46`（需 telemetry 开）。
- Claude 转录扫描与估算：`src/main/claude-usage/`（`scanner.ts`、`claude-model-pricing.ts:48 MODEL_PRICING`、`claude-usage-report-aggregation.ts:31-72`），持久文件 `src/main/claude-usage/store.ts:67`（`userData/orca-claude-usage.json`）。
- by-run 归属先例：`src/main/claude-usage/claude-usage-automation-attribution.ts:22 resolveAutomationRunUsage`（按 providerSessionId），字段 `estimatedCostUsd` / `estimatedCostSource`；Codex 同：`src/main/codex-usage/codex-automation-run-attribution.ts:125-158`。
- `steward_runs` 里已有 `providerSessionId`，但**没有任何 token/成本列**。

## 6. GitHub：有 gh 与 REST(ETag) 轮询，无 webhook

- `gh` 调用 `src/main/git/command-runner/gh-exec-file.ts`、`src/main/github/gh-utils.ts`；REST 再验证 `github-rest-revalidation.ts:1-32`。
- PR 刷新 pacing：`pr-refresh-coordinator.ts`、`pr-refresh-pacing.ts:3-6`（后台 5 分钟 / 最多 20 次 / 最小间隔 10s；活跃 30s / 3 次）、`pr-refresh-rate-limit-gate.ts`。
- issue/PR 读写：`src/main/github/issues.ts`、`issue-create.ts`、`issue-update.ts`、`client.ts`。
- **无 webhook 接收端**（全仓仅一个 UI fixture 命中）。

## 7. IM：飞书/企微/钉钉为零；Slack 仅空壳契约

- `grep -rni "feishu|dingtalk|wecom|lark"` 在 `src/` 无业务命中。
- Slack/Discord/Linear 只有 Orca Cloud connector 契约：`src/shared/connector-cloud-contract.ts:8-25,41`、`src/main/connector-cloud/connector-poll-client.ts:1-3`；`cloud/apps/relay` 无 connector 适配。
- M2 通知通道：Electron 原生通知 + 手机 push（`src/main/notifications/notification-delivery-service.ts:1`、`src/main/runtime/push/desktop-push-service.ts`，orcad 里启动于 `orcad-entry.ts:313-319`）。

## 8. 定时器：steward 用 60s setInterval；automations 有可复用 RRULE 调度

- `src/main/steward/router/tick.ts:14,24-65`（`TICK_INTERVAL_MS = 60_000`，`unref()`），挂载 `router-runtime.ts:183-202` + stall 扫描（`:54`）。
- 资源调度：`src/main/automations/service.ts:45`（60s tick）、fields `rrule`（`src/shared/automations-types.ts:130`）；headless `src/main/orcad/orcad-automations.ts:11-20`；automations 会让 orcad 不空闲退出（`orcad-entry.ts:342`）。
- 进程级看门狗另有 `src/main/hang-watchdog/`、`update-install-exit-watchdog`，非业务 watchdog。

## 9. 账本扩展点：schema v8，加表须登记 4 处 + 迁移步骤

- `LEDGER_SCHEMA_VERSION = 8`（`schema.ts:3`）；`LEDGER_TABLES_ADDED_IN`（`:26-38`）；列白名单 `LEDGER_TABLE_COLUMNS`（`:55-133`）；`CREATE_LEDGER_SQL`（`:134-260`）。
- 迁移：`migrate-v7-to-v8.ts:13-27,41+`（建表 → 加列 → 依赖新列的索引，三步有序）；`migration-steps.ts:19-60` 要求新步骤追加到**每个**源版本 tier 末尾。
- `steward_decisions.triggerId TEXT NOT NULL UNIQUE`（`schema.ts:224`）：外部 trigger id 必须全局唯一。

## 10. 进程间：IPC 只在桌面主进程注册；orcad 无 renderer

- `registerStewardHandlers`（`src/main/ipc/steward.ts:50-60`）只由 `register-core-handlers.ts:59,235` 调用；preload `src/preload/api/steward-bridge.ts:26-42`。
- orcad 无 BrowserWindow，PTY 走 `registerHeadlessPtyRuntime`（`src/main/ipc/pty/register-headless-runtime.ts:13-35`）；UI 走 web client + `OrcaRuntimeRpcServer`（`orcad-entry.ts:83-90`），**尚未注册任何 steward RPC**。

## 可能推翻 M4 假设的事实（摘要）

1. `orca serve` 现在完全不跑 steward；接上要换 PTY sink（headless），`boot.ts:26-30` 已写明 headless host 的 `canSpawn` 返回 false。
2. boot/router 是进程级单例；当前「升级不中断」实际等于「升级后由 boot 恢复重放」。
3. daemon 已跨版本存活，但只托管 PTY；router 放进 daemon 会与其陈旧性/代际设计冲突。
4. 成本数据可按 providerSessionId 归属（automation 先例），但源在 transcript 扫描与 JSON 文件，不在 SQLite；orcad 是否启动扫描器未见证据。
5. IM 通道为零，需从凭证存储、入站接收、去重从头建。
6. GitHub 只有轮询，外部 trigger 须共用 PR refresh 的 pacing 预算，否则撞限速。
7. automations 的 RRULE 调度可复用，但有历史「cron 解析修复改变已存 schedule 含义」事故（`schedule-drift-report.ts`）。
8. schema 迁移要一次改 4 处 + 新迁移步骤，否则老库变 unreadable。
9. 外部 trigger id 与 `steward_decisions.triggerId UNIQUE` 必须对齐设计。
10. 没有业务 watchdog：`stall-scan.ts`（120 分钟无事件只写一条事件，不 kill 不重启）。
11. 双形态守护在 daemon 生命周期上已分叉（桌面 daemon 随登录会话退出，headless 不随）。

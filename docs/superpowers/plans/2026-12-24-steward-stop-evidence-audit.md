# 停止证据落账（D-M5-12）实现计划

状态（2026-12-24）：已执行完毕并收口——提交 `26f9bc20fe..f717c53f01`，两路独立评审 + delta 复评 + 收口确认 P0~P3 清零，台账见 `.superpowers/sdd/2026-11-15-steward-m4/progress.md` 第九十七批。复选框按仓库惯例不逐条回勾。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task (this run executes inline). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把停止通道从宿主拿到的证据类别（`ptyKilled` / `ptyStopVerdict` / `ptyStopReason`）写进账本自己的终止记录，使事后审计分得开「证明杀掉了」与「请过了、交给退出结算」，而不必回来读代码推。

**Architecture:** 三段各加一处、互不重复：admission 把 `RuntimeTerminalClose.ptyStopReason` 带出来（不扩 `RuntimeStop` 形状）；`stopAndSettle` 按三条出口分别落笔——`killed` 随结算的 facts、`unverifiable` 就地补写停止**之前**已落的那条记录（新 store 方法 `annotateWatchdogTermination`，单条 `UPDATE ... json_patch`）、`live` 随 `stop-unconfirmed` 卡的 payload。不新增事件 kind、不改任何判据读取点。

**Spec:** `docs/superpowers/specs/2026-12-08-steward-m5-look-around-design.md` §4.9 的「证据落账（D-M5-12）」bullet、§5 的 A-M5-12、§6 的对应加性面

**台账：** 沿用程序级台账 `.superpowers/sdd/2026-11-15-steward-m4/progress.md`，本计划记为**第九十七批**。

## Global Constraints

- 新代码禁用 `as` 与非空断言（仓库红线，memory `orca-changed-quality-new-code-rules`）；确需处按仓内既有写法带 `oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY:`。
- 不写文案测试；oxfmt/oxlint 为格式与静态口径；`max-lines` 300（`.ts`，skipBlankLines+skipComments）/ 800（测试）。
- vitest 单 worker；**本机不跑重活**（memory `no-local-heavy-runs`）——测试/型检只在宿主 `qdm@10.0.91.217` 跑，`pnpm test <路径>`（仓配置 30s 超时，不用裸 `vitest run`），全量 `pnpm tc:node` 只在 172.16.81.190 可达时跑，否则记「未跑」。
- 提交信息中文正文 + `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`；`docs` 与 `.superpowers` 被 gitignore，需 `git add -f`。
- 不碰测试机 `~/accept` 验收实例、不停 daemon `63808`、不动别人起的进程。

---

### Task 1: admission 带出宿主的原话

**Files:**

- Modify: `src/main/steward/watchdog/stop-and-settle.ts`（`StopAdmission` 的两个 `stopped:true` 变体各加 `ptyStopReason?: string`）
- Modify: `src/main/steward/router/router-stop-run.ts:216-225`（`admissionOf`）
- Create: `src/main/steward/router/router-stop-admission.test.ts`
- Modify: `src/main/steward/router/router-stop-pty.test.ts`（既有 `toEqual` 期望补字段）

**Interfaces:**

- Consumes: `RuntimeTerminalClose.ptyStopReason?: string`（`src/shared/runtime-terminal-contracts.ts`）
- Produces: `StopAdmission` 的 `stopped:true` 两变体都带可选 `ptyStopReason?: string`；`admissionOf(close)` 在 `close.ptyStopReason` 是字符串时原样带出，否则不写该键。

- [ ] **Step 1: 写红的用例**（`router-stop-admission.test.ts`，直接调 `admissionOf`）：
  - `carries the host's sentence out of a proven kill` → `admissionOf({handle:'h', tabId:'t', ptyKilled:true, ptyStopReason:'paneless-pty-stop:killed'})` 得 `{stopped:true, ptyKilled:true, ptyStopReason:'paneless-pty-stop:killed'}`。
  - `carries the host's sentence out of an unverifiable close` → `{...ptyKilled:false, ptyStopVerdict:'unverifiable', ptyStopReason:'its SSH provider is no longer registered'}` 三字段齐全。
  - `leaves the reason off when the host gave none` → `{ptyKilled:true}` 不带 `ptyStopReason` 键（`'ptyStopReason' in admission === false`）。
  - `keeps a live verdict and its sentence` → `{ptyKilled:false, ptyStopVerdict:'live', ptyStopReason:'x'}`。
- [ ] **Step 2: 跑红**（测试机）：`pnpm test src/main/steward/router/router-stop-admission.test.ts`；Expected: 前两条失败（字段缺席），后两条通过（钉现状）。
- [ ] **Step 3: 实现**：`StopAdmission` 两变体加 `ptyStopReason?: string`；`admissionOf`：
  ```ts
  const reason = close.ptyStopReason
  const carried = typeof reason === 'string' && reason !== '' ? { ptyStopReason: reason } : {}
  ```
  `ptyKilled:true` 返回 `{ stopped: true, ptyKilled: true, ...carried }`；否则 `{ stopped: true, ptyKilled: false, ...(verdict...), ...carried }`。
- [ ] **Step 4: 更新 `router-stop-pty.test.ts` 的精确期望**：`detailedStopOf` 的 `toEqual` 现多出 `ptyStopReason`——killed 期望加 `ptyStopReason: 'paneless-pty-stop:killed'`，live/unverifiable 期望加 `ptyStopReason: 'paneless-pty-stop:live'` / `'paneless-pty-stop:unverifiable'`（共 5 处，含 single-flight 那两处）。
- [ ] **Step 5: 跑绿** 两个文件；Expected: 全过。
- [ ] **Step 6: 提交** `feat(steward): 停止 admission 带出宿主给出的 ptyStopReason`

---

### Task 2: store 就地补写终止记录

**Files:**

- Modify: `src/main/steward/ledger/store-watchdog-writes.ts`（新方法）
- Modify: `src/main/steward/ledger/store-api.ts:200-205`（声明）
- Modify: `src/main/steward/ledger/store-run-writes.ts`（`WatchdogSettleInput.facts` 文档补一句：宿主答案由结算方并入）
- Modify: `src/main/steward/ledger/store-run-settlement.test.ts`（新增 describe 块）

**Interfaces:**

- Produces: `annotateWatchdogTermination(runId: string, facts: Readonly<Record<string, unknown>>): void` —— 一次 `runSerializedWrite` 里一条 `UPDATE steward_events SET payload = json_patch(payload, ?) WHERE id = (SELECT id FROM steward_events WHERE runId = ? AND kind = 'watchdog-terminated' ORDER BY id DESC LIMIT 1) AND json_valid(payload)`；无记录、payload 非 JSON 时 no-op（不抛、不新造行）。

- [ ] **Step 1: 写红的用例**（`store-run-settlement.test.ts` 追加 `describe('annotateWatchdogTermination', ...)`）：
  - `merges the stop evidence into the record the stop already wrote` → 先 `recordWatchdogTermination({reason:'look-timeout', detail:'d', facts:{noCommandsAtStop:true}})`，再 `annotateWatchdogTermination('r1', {ptyKilled:false, ptyStopVerdict:'unverifiable', ptyStopReason:'paneless-pty-stop:unverifiable'})` → 解析 payload 得六键全在、`reason`/`detail`/`noCommandsAtStop` 原样、`watchdog-terminated` 仍 1 条。
  - `annotates only the newest record when a run carries two` → 直接 `appendEvent` 造两条（id 递增）→ 只最新那条多出字段，旧那条逐字节不变。
  - `writes nothing for a run with no termination record` → 0 条，不抛。
  - `leaves another run's record alone` → r1/r2 各一条，只动 r1。
  - `refuses to rewrite a payload that is not JSON` → `appendEvent` 一条 payload `'not-json'` 的 `watchdog-terminated` → 调用后该行 payload 仍是 `'not-json'`、不抛。
- [ ] **Step 2: 跑红**：`pnpm test src/main/steward/ledger/store-run-settlement.test.ts`；Expected: `store.annotateWatchdogTermination is not a function`。
- [ ] **Step 3: 实现**（`store-watchdog-writes.ts`，方法 docstring 写明：只补最新一条、no-op 的两条路径与原因——记录是停止前落的、live/refused 会把它撤掉，补写不能造出「停过」的假象）。
- [ ] **Step 4: 跑绿** 同 Step 2。
- [ ] **Step 5: 提交** `feat(steward): 终止记录可就地补写停止证据`

---

### Task 3: stopAndSettle 三条出口各落一处证据

**Files:**

- Modify: `src/main/steward/watchdog/stop-and-settle.ts`（`stopAndSettle` 三个分支）
- Modify: `src/main/steward/watchdog/stop-and-settle-look.test.ts`（新用例）
- Modify: `src/main/steward/router/router-stop-pty.test.ts`（经 `settleStop` 的端到端 payload 断言）

**Interfaces:**

- Consumes: Task 1 的 `StopAdmission.ptyStopReason`、Task 2 的 `store.annotateWatchdogTermination`。
- Produces: 终止记录 payload 的字段集 `{reason, detail, ...facts, ptyKilled, ptyStopVerdict?, ptyStopReason?}`；`stop-unconfirmed` 卡 payload 的字段集 `{detail, reason, runId, ptyStopVerdict:'live', ptyStopReason?}`。

- [ ] **Step 1: 写红的用例**（`stop-and-settle-look.test.ts`，另加带 reason 的 helper）：
  - `writes the host's evidence into the record a proven kill settles` → `stop: () => Promise.resolve({stopped:true, ptyKilled:true, ptyStopReason:'paneless-pty-stop:killed'})` → 记录 payload 解析后含 `ptyKilled:true`、`ptyStopReason:'paneless-pty-stop:killed'`，且 `watchdogOf` 仍是 `look-timeout`。
  - `annotates the kept record with what the host answered when the kill is unverifiable` → `{stopped:true, ptyKilled:false, ptyStopVerdict:'unverifiable', ptyStopReason:'its SSH provider is no longer registered'}` → 记录仍 1 条，payload 含 `ptyKilled:false`、`ptyStopVerdict:'unverifiable'`、`ptyStopReason`。
  - `puts the live verdict on the card that asks a person, since the record is retracted` → 非 look run、`stop` 回 `{stopped:true, ptyKilled:false, ptyStopVerdict:'live', ptyStopReason:'x'}` → `interrupted` 卡 payload 解析后含 `ptyStopVerdict:'live'`、`ptyStopReason:'x'`，记录 0 条。
  - `keeps the look note payload exactly as the look pass built it` → look run + live + `card: timeoutNote()` → note payload 逐字节等于 `timeoutNote().payload`。
- [ ] **Step 2: 跑红**（测试机，新文件）→ 前三红、最后一条绿（钉边界）。
- [ ] **Step 3: 实现**：
  - `evidenceOf(admission)`（模块内小函数）：`{ptyKilled: admission.ptyKilled, ...(admission.ptyKilled ? {} : admission.ptyStopVerdict === undefined ? {} : {ptyStopVerdict: admission.ptyStopVerdict}), ...(admission.ptyStopReason === undefined ? {} : {ptyStopReason: admission.ptyStopReason})}`。
  - `killed` 分支：`facts: {...input.facts, ...evidenceOf(admission)}`（facts 恒有——证据总要写）。
  - `await-exit` 分支：`input.store.annotateWatchdogTermination(input.run.id, evidenceOf(admission))` 后再 `writeStopNote(input)`。
  - `live` 分支：`interrupted` 卡 payload 加 `ptyStopVerdict: 'live'` 与（有则）`ptyStopReason`。
- [ ] **Step 4: 跑绿**；并回归 `pnpm test src/main/steward/watchdog src/main/steward/router src/main/steward/look src/main/steward/ledger`（已知 `store.test.ts > defaultLedgerPath` 既有环境红，如实记）。
- [ ] **Step 5: 提交** `feat(steward): 停止的证据类别落进终止记录`

---

### Task 4: 变异、宿主门径、独立评审、台账、推送、部署

- [ ] **Step 1: 变异先证落盘**（memory `mutation-test-green-means-nothing-until-applied`），逐条点名期望变红的用例：
  - M-a `admissionOf` 不传 `ptyStopReason` → `carries the host's sentence out of a proven kill` + `router-stop-pty` 的 killed 期望红。
  - M-b `await-exit` 分支删 `annotateWatchdogTermination` 调用 → `annotates the kept record…` 红。
  - M-c `annotateWatchdogTermination` 的 SQL 去掉 `AND json_valid(payload)` → `refuses to rewrite a payload that is not JSON` 红（json_patch 抛错，run 失败）。
  - M-d live 分支卡 payload 删 `ptyStopVerdict` → `puts the live verdict on the card…` 红。
    每次改完 `git diff` 确认注入生效，还原后核 sha。
- [ ] **Step 2: 宿主门径**（测试机）：相关 vitest、`bun check src/main/steward/watchdog` / `src/main/steward/router` / `src/main/steward/ledger`、`pnpm oxlint` 改动文件、`pnpm check:max-lines-ratchet`；`oxfmt --check` 本机可跑（快）。全量 `pnpm tc:node` 记「未跑」（81.190 12-24 复测 100% 丢包）。
- [ ] **Step 3: 独立评审**：冻结提交后起两路只读评审（正确性/状态机面、store/审计面），按 §13 循环到 P0–P3 清零，报告入库 `reviews/batch97-*.md`。
- [ ] **Step 4: 台账**：追加「第九十七批」，并补记本窗口的收尾项（真机 UI 复验、R2 用例 `1f72389014`、计划状态行 `32e254ccda`、81.190 复测、upstream fetch 结果）。
- [ ] **Step 5: 收口**：`git push origin feat/steward-m4`（带 `-c http.postBuffer=524288000`，普通推、不 force），本地 `main` 快进，`git ls-remote` 核对；测试机 `deploy-20261214b` 打部署提交（含 `steward-suggestions-pane.test.tsx` 与批 97 文件），按需重启 dev 实例并核验。

## Review Focus

评审最可能挑、而单测不一定覆盖的：

1. **json_patch 的运行时可用性**：仓里已有 `json_extract`/`json_valid`/`json_set`，但 `json_patch` 是首次用于账本写；`json_valid` 守卫是否足够（非 JSON 行不抛、不改写），`ORDER BY id DESC LIMIT 1` 与 `watchdogOf` 的 `events.at(-1)` 口径是否一致。
2. **补写与撤回的次序**：`unverifiable` 分支记录是停止前写的；若并发另一路已把记录撤回（refused/live），补写必须 no-op 而不是复活记录。
3. **`facts` 合并方向**：`killed` 分支 `{...input.facts, ...evidence}`——证据键与调用方 facts 键不冲突（`noCommandsAtStop`），但若将来撞键，宿主答案应赢还是调用方应赢。
4. **look note 载荷不动**：`writeStopNote` 写调用方 card 逐字节；确认没有顺手把证据塞进 note。
5. **不新增判据**：确认 `ptyKilled`/`ptyStopVerdict`/`ptyStopReason` 在账本里只被写入，没有任何读者拿它们做状态判定（`watchdogOf`/`watchdogTerminated`/`settledStateFor` 不变）。

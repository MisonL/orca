# 复评报告（delta 轮）：批次 95 复审 P3 收口 `f658424b3a..e56c85ebc8`

**评审者**：运行期 PTY 语义视角（原评审者，续跑 delta）
**被评提交**：`e56c85ebc8`（HEAD 即该提交；比较基线 `f658424b3a`）
**时间**：2026-12-23T14:15Z（原样转存自评审者最终报告）
**方式**：只读代码，未跑测试/构建/typecheck

---

复评结论（批次 95，delta 轮 `f658424b3a..e56c85ebc8`，被评提交 `e56c85ebc8`）

审查对象：单提交 `e56c85ebc8`（10 文件，+198/−6：4 处源码修复、4 个测试文件新增、另含两份复审报告）。工作树 HEAD 已核对为 `e56c85ebc8`。本轮只读代码核对，未在本机跑任何测试/构建；协调者给出的测试机数字（聚焦 4 文件红转绿 33/33、steward 1455、ipc/pty+relay+runtime 1453、bun check 0 错、变异 4/4）视为「未复跑」，下面每条测试固定力的判断是我读源码推出来的。

## 一、四条修复逐条裁决

1. **N1（state-machine P3-1，越界 verdict 折进结算）— 已修。**
   `src/main/steward/router/router-stop-run.ts:156-160`：`panelessStopOf` 在 `verdict === null` 之后加了白名单 `verdict !== 'killed' && verdict !== 'live' && verdict !== 'unverifiable' → return null`。`null` 回到 `stopDetailedOnce` 的既有拒绝路径（`router-stop-run.ts:103-110`：`console.error` + `{stopped:false, kind:'failed'}`；watchdog 侧经 `detailedStopOf`→`askToStop` 归为 `refused`，会把本次 `recordWatchdogTermination` 撤回）。宿主答 `undefined`/其他值不再被 `admissionOf` 当作 `ptyKilled:false` 写入结算。方向安全。

2. **N1-runtime（同步抛错 probe）— 已修。**
   `src/main/runtime/pty-stop-without-pane.ts:83-88`：`probe.call` 移进 async IIFE，同步 throw 变成 rejection，与「probe 返回已拒绝 Promise」落进同一个 `.catch(() => 'unverifiable')`；`overdue` 定时器仍在 `finally` 清理。行为与拒答路径一致——没有任何关于进程的证明，故 `'unverifiable'`（不写状态、等退出结算），不是「什么都没问」的 `null`。同步抛错以前会冒成 `stopPtyWithoutPane` 的 rejection，现在被统一，无未处理 rejection 残留。

3. **N2（relay-bridged 分支 `finishPtyShutdown → null` 仍答 true）— 已修。**
   `src/main/ipc/pty/runtime/kill.ts:226-238`：`retired === null` 时 `return false`，不调用 `publishSyntheticExit`。核对 `src/main/ipc/pty/provider/liveness.ts:113-131`：`finishPtyShutdown` 在 incarnation 不匹配时于 `clearProviderPtyState`/`markSshRemotePtyLease`/`ptyOwnership.delete` 之前就返回 `null`，所以同 id 重生的持有者状态不动。返回 `false` 进 `stopAndWaitPtyFromRuntimeController` 的 `finally`（`kill.ts:193-198`）：`relayOwesStop` 为真时不调 `clearPtyStopRequest`，与既有 relay 语义（`kill-legacy-relay-bridged.test.ts:170` 钉住「relay owes stop 不清请求标记」）一致。主线分支（`kill.ts:303-308`）原本就守了这个 `null`，现在两路一致。

4. **N3（并发 `stopAndSettle` 留下两条 `watchdog-terminated`）— 已修。**
   `src/main/steward/ledger/store-watchdog-writes.ts:59-74`：`recordWatchdogTermination` 在 `runSerializedWrite` 内（实现是同步 `BEGIN IMMEDIATE`，见 `serialized-writer`，两次写不会在其间交错）先 `if (this.watchdogTerminated(input.run.id)) return`。核对各分支的交互：
   - `refused`/`already-ended`/`live`：`retractWatchdogTermination` 是整行 `DELETE ... WHERE runId = ? AND kind='watchdog-terminated'`，幂等；
   - `killed`：先 retract 再 `terminateRunForWatchdog` → `settleRunWithoutRecord` 不论 CAS 结果都会插事件，所以两个并发调用合并后仍恰好 1 条；
   - 撤回后下一轮合法重试：行已删，`watchdogTerminated` 为假，照常写入，不被幂等守卫误伤；
   - 读者口径核对：`watchdogOf`（`watchdog-facts.ts`）= 最后一条事件、`watchdogTerminated` = 存在性 `LIMIT 1`，stall/progress 扫描在 `watchdogOf !== null` 时跳过整 run（`stall-watchdog.ts:36`、`progress-watchdog.ts:35`），没有路径依赖「同一 run 多条终止记录」。
     唯一语义差异：第二次并发调用的 `at`/`detail` 不再覆盖第一次（保留首条内容）。各调用点的 detail 来源对同一 run 是同一份（look 的 note 走独立的 `appendProjectEventOnce` 去重键），没有读者需要后写覆盖，不构成问题（注释已写明「readers take existence or the last row」）。

## 二、新增测试的固定力（反向推导变异是否变红）

- `pty-stop-without-pane.test.ts:63`（同步 throw 的 probe 期望 `'unverifiable'`）：撤掉 async IIFE 回到旧写法，`stopPtyWithoutPane` 的返回 Promise 会 reject，`resolves.toBe('unverifiable')` 变红。
- `router-stop-pty.test.ts:179`（`stopPtyById: async () => undefined`，`@ts-expect-error`）：撤掉白名单，`undefined` 经 `panelessStopOf` 变成 `{stopped:true, ptyKilled:false, ptyStopVerdict: undefined}`，`createStopRun` 只看 `=== 'live'` 会答 `'stopped'`、`console.error` 不被调用，三处断言至少两处变红。
- `legacy-relay-bridge-runtime-exit.test.ts:205`（`onShutdown` 钩子在 relay 关停中途把 incarnation 换成 `inc-respawn`）：撤掉 `retired === null` 守卫，`stopAndWaitPtyFromRuntimeController` 答 `true`，`resolves.toBe(false)` 变红。（`publishSyntheticExit` 在 `incarnationId === null` 时早退，所以第二断言主要钉「没有误退役」，第一断言钉返回值本身。）
- `stop-and-settle-look.test.ts:204`（`Promise.all` 两次 `stopAndSettle`，期望恰好 1 条 `watchdog-terminated`）：撤掉幂等守卫，两次 `recordWatchdogTermination` 各插一行，`toHaveLength(1)` 变红（得 2）。

四条都钉在本次修复的行为点上，没有「测了但测不到改坏」的情况。

## 三、修复是否引入新问题（范围：4 个源码文件 + 相关测试）

未发现新缺陷。逐点核对过：

- 白名单拒绝后 `stopDetailedOnce` 仍保证 `inFlight` 再读一次（`router-stop-run.ts:100`），不会把已结束的 run 拒绝成 `failed`；
- 幂等守卫只在 `recordWatchdogTermination` 内，不影响 `terminateRunForWatchdog`（它本来就该写终止记录，`store-watchdog-writes.ts:37`）；
- relay 分支返回 `false` 后调用方得到「未证明停止」，不会写合成退出，也不会结算 run；
- 单飞（`stopsInFlight`）未被改动，`finally` 删除条目照旧。

## 四、非阻塞观察（不计为 finding）

- `router-stop-run.ts:108` 的报错文案仍是「maps to no terminal handle, and the run is still in flight」，现在同时用于「宿主答了契约外值」的情况，措辞略不贴切；建议后续顺手改成覆盖两种原因，但不影响行为，也不属于本提交引入。
- `kill.ts:213` 在 relay 分支先 `markPtyStopRequested(ptyId)`，重生者顶替后该标记仍挂在同一 ptyId 上（`relayOwesStop` 为真时 `finally` 不清）；这是本提交之前就有的行为，不在本次 delta 内。
- 我的第 1 轮 P2-1(c)（审计原因/verdict 结构化落台账）仍为未做的 backlog 项，本提交未声称处理，不改变上轮判断。
- 提交顺带包含两份复审报告（`.superpowers/sdd/.../reviews/batch95-rereview-*.md`），属过程记录，非代码范围。

## 五、计数与建议

P0：0　P1：0　P2：0　P3：0（本轮 delta 0 findings）。

建议合并。说明边界：本轮为只读源码审查，未复跑测试；全量 `pnpm tc:node` 因构建机 172.16.81.190 不可达未跑，按提交说明记录为未覆盖项。

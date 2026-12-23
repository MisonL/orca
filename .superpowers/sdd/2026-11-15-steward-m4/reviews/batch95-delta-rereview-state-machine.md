# 复评报告（delta 轮）：批次 95 复审 P3 收口 `f658424b3a..e56c85ebc8`

**评审者**：状态机视角（原评审者，续跑 delta）
**被评提交**：`e56c85ebc8`（HEAD 即该提交；比较基线 `f658424b3a`）
**时间**：2026-12-23T14:49Z（原样转存自评审者最终报告）
**方式**：只读代码，未跑测试/构建/typecheck

---

Delta 复评（`f658424b3a..e56c85ebc8`，单提交 `e56c85ebc8`，HEAD 即该提交，工作树范围与 `git diff --stat` 核对一致）。全程只读，未跑任何测试、构建或 typecheck；提交里写的 4 条"先红后绿"、变异红、1455 过、bun check 0 错、oxlint 0 均为作者报告，我未复跑；`pnpm tc:node` 作者亦未跑。

## 四条修复逐条裁决

| 原编号                                        | 裁决 | 依据（本人读到的代码）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1（越界裁决被读成 stopped）                  | 已修 | `src/main/steward/router/router-stop-run.ts:158-160`：`verdict` 非 `killed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | live | unverifiable`时返`null`，早于 `console.warn`与折叠，调用方回落到`router-stop-run.ts:107-110`的`console.error`+`'failed'`。用例 `src/main/steward/router/router-stop-pty.test.ts:179-197`用`stopPtyById: async () => undefined`断言`createStopRun === 'failed'`、state 仍 running、termination 0；去掉白名单该函数走 :168-177 返回 `stopped:true`（`ptyStopVerdict: undefined`非`'live'`），`createStopRun`返`'stopped'`，用例变红。 |
| N1-runtime（同步抛错 probe 变 rejection）     | 已修 | `src/main/runtime/pty-stop-without-pane.ts:85-88`：async IIFE 把 `probe.call` 的同步 throw 与拒绝折进同一 `.catch → 'unverifiable'`；`answered` 始终带 catch，即便 `overdue` 竞速先赢也无未处理拒绝；timer 的 `clearTimeout` 在 `finally` 未动。用例 `src/main/runtime/pty-stop-without-pane.test.ts:63-76` 给同步 throw 的 `probePtyLiveness`，断言 resolves `'unverifiable'`；退回 `.then(...).catch(...)` 则 `livenessVerdictOf` reject、`stopPtyWithoutPane` reject，用例变红。                                                                                                                                                                                                   |
| N2（relay 支未查 `finishPtyShutdown → null`） | 已修 | `src/main/ipc/pty/runtime/kill.ts:229-235`：先取 `retired = finishPtyShutdown(...)`，`null` 时 `return false` 且不走 `publishSyntheticExit`，与主路径 `kill.ts:302-308` 对齐；`relayOwesStop`（`:187-188,194-197`）对 relay 终停为真，答 `false` 仍不清 closing 标记，语义自洽。用例 `src/main/ssh/legacy-relay/legacy-relay-bridge-runtime-exit.test.ts:205-226` 在 `relay.onShutdown` 钩子里改写 `ptyIncarnationById` 为 `inc-respawn`，断言 resolves `false` 且 incarnation 保留；去掉守卫时 `stopped` 为 `'reported'`，`:239` 返 `true`，用例在 `toBe(false)` 变红。`publishSyntheticExit` 对 `null` 本就早退（`kill.ts:38-40`），故旧代码无假退出，仅错答 true，与本条命名一致。 |
| N3（两并发 `await-exit` 写两条终止记录）      | 已修 | `src/main/steward/ledger/store-watchdog-writes.ts:64-66`：在 `runSerializedWrite` 事务内先 `watchdogTerminated(runId)` 存在即跳过；`SerializedWatchdogWriter` 继承链可访问该 protected 方法（`store-run-writes.ts:348-356`）。撤销/存活/已结束分支先 `retractWatchdogTermination` 全删，后续 pass 可再记，无锁死；`killed` 支走 `retract + terminateRunForWatchdog` 不经本方法，无相互影响。用例 `src/main/steward/watchdog/stop-and-settle-look.test.ts:204-226` 并发两次 `stopAndSettle(unverifiable)`，断言两次均 `await-exit` 且恰 1 条 `watchdog-terminated`；去守卫即写 2 条变红。                                                                                              |

## 新缺陷检查（8 文件 + 4 测试范围）

未发现新引入缺陷。顺带核过的点：

- 白名单守卫生效路径与 `detailedStopOf`/`admissionOf` 一致：`undefined` 在两个通道都落 `{stopped:false, kind:'failed'}`，无通路把它读成已停。
- N3 守卫改变的唯一语义是并发不同原因时"先写者胜"（原先后写行在 `watchdogOf` 的 `at(-1)` 中胜出）。生产读者只有 `watchdogOf`/`watchdogTerminated` 做存在性与标签用途，无计数读者；且 look 与非 look 运行由各自的扫描入口互斥，实际不会出现异因并发，不计为发现。
- 新代码规范：新增生产/测试行无 `as T` 与非空断言，仅 `stop-and-settle-look.test.ts:212` 一处 `as const`（仓库允许）；`router-stop-pty.test.ts:185` 的 `@ts-expect-error` 在 `strict: true`（`node_modules/@electron-toolkit/tsconfig/tsconfig.json`）下确有错误可兜，不会因未用指令报错。

## 计数

P0: 0 / P1: 0 / P2: 0 / P3: 0（0 findings）。

合并建议：四条修复均成立且被新用例钉住（每条的变异点都能让对应新增用例变红），未引入新问题，可合并。验证边界：测试绿、typecheck 未由我复核，`pnpm tc:node` 尚未在任何一方跑过。

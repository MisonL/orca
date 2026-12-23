a1369b76765c76429
call_96e323a3b30e4d6ea0b3aa7e
/private/tmp/claude-501/-Users-mison-Documents-New-project/742ed5f6-d632-4b8c-bb7e-38f9e1190a51/tasks/a1369b76765c76429.output
completed
Agent "Review runtime PTY stop semantics" finished
<note>A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.</note>

# 评审结论：D-M5-10 无 pane 停止通路

先给总判断：三值裁决的**映射本身没有说谎的箭头**，规范 §4.9 引用的行号（contract `kill`:156 / `stopAndWait`:159-162 / `probePtyLiveness`:227-228、`kill.ts:25/282`、`operations.ts:97-99`、`register-handlers.ts:250`、`runtime-identity-state.ts:389`——实际在 `construction/` 下）全部核对为真；双宿主装 controller 的说法成立（桌面经 `attach-main-window-services.ts:97`、orcad 经 `register-headless-runtime.ts:25` → `registerPtyHandlers` → `installPtyRuntimeController`，且 `orcad-entry.ts:260` 先于 `:312` 的 steward 启动；controller 未装的窗口期模块返回 `null` 走原有响式拒绝，方向安全）。但有一个真缺陷（P1，违反规范自己写的“有界”）、两个并发/证据边界问题（P2）、若干 P3。逐条如下。

---

## P1-1 · `stopAndWait → false` 后的探测腿完全无界，最坏 ~70 秒挂住一分钟一跳的扫描

- **位置**：`/Volumes/Work/code/orca/src/main/runtime/pty-stop-without-pane.ts:44,72`（`verdictOfAbsence` 调 `probePtyLiveness` 不带任何预算）；`/Volumes/Work/code/orca/src/main/ipc/pty/runtime/operations.ts:101-104`——生产探测在答复前先 `await startupPromise`，**没有 deadline**；调用方 `/Volumes/Work/code/orca/src/main/steward/router/router-stop-run.ts:113,141` 只把 `deadlineMs` 传给了 `stopAndWait`。
- **机制**：`stopAndWaitPty` 在 daemon 启动竞态里输掉时**有界地**返回 false（`kill.ts:238-249`），随后新模块立刻调探测，探测对**同一个卡住的 startupPromise** 无界 `await`。桌面宿主该 promise 由 `main-process-pty-startup.ts:218` 的 `localPtyProviderStartupReady` 供给，fail-open 上限是 `LOCAL_PTY_STARTUP_FAIL_OPEN_TIMEOUT_MS = 60_000`（`first-window-startup-services.ts:21`）。即 `kill.ts:240` 注释里“the longer fail-open startup cap”被新通路原样继承——规范 §4.9 专门写了“有界……不能被一次停止长期占住”，而这恰好是唯一会长期占住的那条腿。
- **放大后果**：`router-runtime.ts:244` 的 `setInterval` 不等上一轮；`stall-watchdog.ts:27/45` 是 `for … await act(…)` 顺序循环。一次挂 ~70s 的 paneless stop 会把该轮所有后续 run 的判定挡住，下一分钟再叠一轮、对同一 run 再叠一个挂死的 `stopPtyById`（探测 await 同一 promise，谁也不设 timer）。orcad 侧 `getLocalPtyProviderStartupPromise` 返回 undefined（`register-handlers.ts:115-121`，headless 不传 option），此害集中在桌面启动/daemon 重启窗口。
- **修法**：`verdictOfAbsence` 里把探测与 `deadlineMs - Date.now()` 竞速（复用 `kill.ts` 的 `delay` 模式），超时返回 `'unverifiable'`；或给 controller 探测加 deadline 参数。顺带一条红线测试（见 P3-4）。

## P2-1 · “owner 证明 pty 不在”与“停止已被证明”并非同一证据强度，且 run-身份（incarnation）在两处被丢弃

针对问题 2 与问题 4 的箭头复核，两个可构造的场景（都不需要假想宿主，走的是生产 controller）：

- **true 箭头**：`kill.ts:294-303`——`finishPtyShutdown` 在探测到同 id 已被新 incarnation 接管时返回 `null` 并**拒绝退役**（`liveness.ts:118-124` 注释：“a same-id respawn owns it now”），`publishSyntheticExit` 对 `null` 直接不发布，但 `stopAndWaitPty` 仍 `return true`。新模块把 true 折成 `'killed'`（`pty-stop-without-pane.ts:44`）→ `terminateRunForWatchdog` 落 `failed` 并把终局归因 watchdog——而这个 id 的进程此刻属于另一条终端，run 自己的进程是否终结并未被这条证据说出。这正是规范让看 `ptyIncarnationById`/`isCurrentPtyExit`/`retireRejectedPty` 的原因：宿主自己判定“身份不符、不退旧账”，本通路却继续把它当“已停”。
- **false→probe(false) 箭头**：`daemon-session-owner-liveness.ts:15-23`——单 daemon（标准桌面/orcad 形态）时直接采用 adapter 探测结果短路返回，**不做 owner inventory 的 `complete` 核对**；而 adapter 层（`daemon-pty-session-control.ts:141-146` 的 legacy `sessions.some(id &amp;&amp; isAlive)`、getSize 的 `size !== null`）对“根本未列出”与“列出且已死”给出的都是 false。对照 `kill.ts` 自己的谨慎路径（`daemon-pty-session-control.ts:210-227` 的 `hostLossSessionIds`/`isUnlistedLostSession` 交叉核对、`unlistedSession` 整套机制的存在理由），可以构造：daemon 崩溃重启后、detached worker 尚未被 re-adopt 的窗口内，探测 false ⇒ `'killed'` ⇒ 账本 `failed`，而 worker 还活着，替代 run 可与它并行——规范自己点名要防的 C-M4-22 形态。
- **裁决**：等价性对“该 id 当前持有者的缺席”是诚实的（contract:227 就是这么定义的），对“run 记录的进程之死”不诚实；`RuntimePtyStopVerdict` 至少在写账时应把证据类别带出去。目前 `router-stop-run.ts:125,134-135` 生成的 `ptyStopReason` 根本没有被 `stop-and-settle.ts` 的任何分支持久化（`terminateRunForWatchdog` 只收 `input.facts`，facts 来自扫描方而非 close），三源 `killed`（proven-stop / relay-bridged 证明 / 纯缺席观测）在账本里塌缩成同一个词。
- **修法**：(a) `kill.ts` 在 `finishPtyShutdown` 返回 `null`（身份不符）时不要把 true 交出去，返回 false——新模块自然落到探测/`unverifiable`，改动最小；(b) 若不改 kill.ts，则新模块把 `stopAndWait→false + probe→false` 的裁决改为 `'unverifiable'`（缺席观测交给随后退出结算，正是 `await-exit` 分支的用途）；(c) 无论选哪种，把证据类别写进终止记录 facts 的 reason 里，审计可回溯。取 (b) 会牺牲一点本批次想修的“永远停不住”，(a)+(现映射) 是更稳的组合。

## P2-2 · 慢 stop × 全员删除式 retract：本轮之后新开了“撤回别人写的终局记录”的窗口

- **位置**：`router-runtime.ts:264-268`（stall/progress 两个扫描同一分钟并行 fire-and-forget，`watchdog-scan.ts:60-63` 的注释明确承认同一 run 可被两个扫描同时命中）；`stop-and-settle.ts:91`（记录先写）、`:104-106/:137`（refused/live 分支 retract）；`store-watchdog-writes.ts:80-85`——retract 是 `DELETE … WHERE runId = ? AND kind = 'watchdog-terminated'`，**无实例 token**，其 docstring 自己写着“Only called before a terminal state exists for the run”，而重叠场景下没人保证这一点。
- **机制/场景**：批处理之前 paneless 分支即时返回 `{stopped:false}`（记录→retract 成对且快），重叠几乎不可见。现在一次 paneless stop 挂 10-70 秒：甲轮（挂死中）最终答 `'live'` 或 `'refused'` 时，乙轮早已用 `'killed'` 走完 `retract + terminateRunForWatchdog`——甲的 retract 把乙刚写的记录整删，run 落 `failed` 却零条 `watchdog-terminated`（正是 `stop-and-settle.ts:113-116` 注释警告的“every reader that counts them”反向形态）；或两路都 await-exit 留下双记录。`markPtyStopRequested/clearPtyStopRequest` 同样无引用计数，甲的 finally 可能清掉乙仍挂着的“closing”标记。
- **修法**：停止通道对 `runId` 做 single-flight（router 层一个 in-flight Set 即可）；或 retract 携带本轮写入的事件 id 只删自己的记录。

## P3 若干

- **P3-1** `pty-stop-without-pane.ts:36-37` 注释过强：“a throw here is the request never having gone out”——`stopAndWaitPty` 在 kill 已发出后的 `publishSyntheticExit → runtime.onPtyExit`（监听器抛错）同样会冒泡成 throw，此时请求已经出去。返回 `null` 方向保守无害，但措辞与规范 §4.9 同句一起改成“throw 之后不再声称任何状态”更准，或对 throw 也走 `verdictOfAbsence`。
- **P3-2** 规范 §6 写类型进 `shared/runtime-terminal-contracts.ts`，实际落在 `runtime/pty-stop-without-pane.ts:9`；且与共享的三值词汇 `PtyLivenessVerdict`（`shared/terminal/pty/lifecycle/pty-liveness-verdict.ts:5-9`）一词之差、语义相邻（对停止的裁决 vs 对 pty 的状态）。改规范或在两处加互指注释。
- **P3-3** `router-stop-run.ts:141` 的 `PANELESS_STOP_WAIT_MS = 10_000` 与 `kill.ts:25` 的 `OBSERVED_EXIT_RECORD_WAIT_MS` 规范称“同源”，实为两个独立字面量；导出共享一个常量，否则漂移无声。
- **P3-4** 测试缺口（`pty-stop-without-pane.test.ts`）：探测**抛错**→`'unverifiable'` 有用例逻辑但没测；“探测腿也受 deadline 约束”完全没钉——正是 P1-1 没有变红测试的原因。`router-runtime.ts:140-141` 的 `?? Promise.resolve(null)` 是对 Promise 返回值的死防御，可去。
- **P3-5** `pty-stop-without-pane.ts:56-57` 注释“a controller that has no such pty answers false”与生产 `kill` 不符：`killPtyFromRuntimeController` 只要 provider 查得到就 `return true`（`kill.ts:133`），false 只在 provider 未注册时出现。行为仍安全（true 后走探测），注释误导。

---

## 六个问题的直接回答

1. **映射是否 sound**：对生产 controller（`controller.ts:72/75/78` 三件全装）逐箭头核过，除 P1-1（时序界）与 P2-1（证据类不等价在两类真机配置下可产生“进程仍活而答 killed”：单 daemon 未列出的 orphan 窗口、同 id 换代时 `kill.ts:294-303` 仍 true）之外没有说反话的箭头；`kill` 回退支在装有 `stopAndWait` 的宿主上是死代码，仅老宿主生效，方向保守。
2. **“缺席=已证停”是否诚实**：对 id 的当前持有者诚实（contract:227 口径），对 run 身份不诚实；建议见 P2-1——至少 distinct reason 落账、best-case 把 probe-假 降为 `unverifiable`、根治在 kill.ts 修 true。
3. **deadlineMs 口径**：`kill.ts` 按绝对 epoch 解释（:220/:234/:246/:300），与调用方 `Date.now()+10_000` 及仓内惯例（`worktree-terminal-stop.ts:224-226`、`worktree-terminal-sleep.ts:163-166` 均传 `teardownRpcDeadline` epoch）一致；`stopAndWait` 内部各 await 有界（relay/startup 竞速、`remainingDaemonRequestTimeoutMs`、listProcesses 超时抛 `TerminalSessionOwnerUnverifiedError`→false、`waitForPtyExitRecord` 有 `Math.max(0,…)` 钳制）——**但探测腿无界，调用可挂 ~70s，确实构成缺陷**（P1-1）。
4. **kill true 证明什么**：只证明“请求被接下”（startup 排队支 :135-141 在什么都没杀之前返回 true；relay 支 :81-83 返回的是 Promise 的真值）。新模块没有把它当证据，回退仍需探测，不比异步路径的门槛低；唯一弱处同上——true 不校验被杀的是不是 run 那一 incarnation，这是宿主 API 本身的 id 口径。
5. **远端/SSH**：`remote:` id 在 `operations.ts:97-99` 直接 null→`unverifiable`；SSH provider 未实现 `probePtyLiveness`、也非 `LocalPtyProvider` → null→`unverifiable`；relay 桥走 `relayOwesStop` 保守语义。**未发现经探测误报 killed 的路径**；误报只能来自 true 箭头，而那是全仓 `stopAndWait` 消费者共担的既有口径。此问核过、成立。
6. **与仓内停终端惯例是否相悖**：不相悖——epoch deadline、先 `stopAndWait` 后 `kill`、`kill` 真值不当证据，都与 `worktree-terminal-stop.ts:214-236`、`worktree-terminal-sleep.ts:146-166` 同构。现成的三值件是 `runtime.getPtyLivenessVerdict` + `summarizeWorktreePtyStopVerdict`（`worktree-terminal-stop-verdict.ts:10-38`），但它读的是事件态缓存，paneless 场景恰恰可能从未记过 verdict，直接探测是合理选择而非漏用现成 helper；命名/文档衔接问题见 P3-2。

**合并建议**：P1-1 与 P2-1(a) 修掉前不建议进主干；P2-2 至少要登记为明确阻塞项（single-flight 一行级改动）。其余 P3 按规矩清零。

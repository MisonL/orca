a5714136e2804ebf1
call_ef93d90279c14e3d80ef026d
/private/tmp/claude-501/-Users-mison-Documents-New-project/742ed5f6-d632-4b8c-bb7e-38f9e1190a51/tasks/a5714136e2804ebf1.output
completed
Agent "Review stop-state-machine correctness" finished
<note>A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.</note>
评审完成。基线：`git -C /Volumes/Work/code/orca diff a88882fa4a..15830245da`，HEAD 即被审版本，相关目录无未提交改动。先读了 spec §4.9（D-M5-10）与 A-M5-10，以其为准逐条对照实现与账本后果。以下只有判断，没有 diff 复述。

## 发现

**P1-1 · 三值 `createStopRun` 把宿主的『live』折叠成 'stopped'，人工 stop 会在宿主证明进程仍活着时把 run 结算成终局并吞掉卡片**

- 位置：`src/main/steward/router/router-stop-run.ts:122-137`（'live' 返回 `stopped:true`）+ `:160-162`（`answer.stopped ? 'stopped' : answer.kind` 抹掉判别）；消费方 `src/main/steward/router/runner-human.ts:282-295`。
- 破坏：`runner-human` 的契约是「runtime 停不住就抛错、卡片继续催（so the person learns the run is still running）」。改前，paneless 在飞 run 的停止恒答 `failed` → 人按「Stop」→ 抛错、卡片留着。改后：本 diff 自己产出的 `stop-unconfirmed` `interrupted` 卡（正文即「host says the process is still alive; it was not stopped」）被人点 Stop → `createStopRun` 再问宿主 → 宿主再答 `live` → 折叠成 'stopped' → `settleRunForHuman` 写终局 `needs-human`、卡片被消费。进程还活着，账本却宣布此事已了，且这张卡之后再无人工停止入口。这正是 C-M4-22「stopped ≠ dead」在人的通道上被反向击穿——替代入口是卡上的 retry-once，会以新 run 贴着一个活 worker 跑。
- 失败场景：a839d6ea 形态复现——look run 掉了 pane、SIGTERM 无效（正是产生 stop-unconfirmed 卡的形态）；人点 Stop；run 变 needs-human、进程继续写工作区。
- 修法（最小、不扩 `RuntimeStop` 形状）：在 `createStopRun` 折叠处把 `close.ptyStopVerdict === 'live'` 判为 `'failed'`（`unverifiable` 保持 'stopped'，与 handle 路径既有语义一致），并补一条路由级用例钉住 `live → createStopRun == 'failed'`。或者让 `runner-human` 改吃 `detailedStopOf` 并对 'live' 走与 `stop-and-settle` 相同的「不结算、继续问人」分支。**spec 本身也漏了这一格**：§4.9/A-M5-10 只钉了 watchdog/look 的详版通道，没有对三值通道的消费方做任何验收——建议按 §31 给 spec 补一条验收行，级别随本条记（属设计缺口，P1）。
- 说明：折叠缺陷在 handle 路径理论上早可触发（`explicit-terminal-close-stops.ts:62` 也会回 'live'），但改前 paneless 形态到不了这里，而 live 形态的卡正是本 diff 引入的流量，故按本 diff 的回归记账。

**P2-1 · A-M5-10 的关键判别（宿主答 `null` 仍须报错答 failed）在路由级没被钉住**

- 位置：`src/main/steward/router/router-stop-pty.test.ts`（「keeps the loud refusal」用例只测了方法缺失，未测方法在而答 `null`；`panelessStopOf` 的 catch 分支 `router-stop-run.ts:112-117` 无用例）。
- 破坏：把 `verdictOfAbsence` 的 null 误改成 `'killed'`、或删掉 `panelessStopOf` 的 try/catch，现有测试全绿——而 spec 原话「宿主答不了时必须仍报错并答 failed（判别：把 null 当成 stopped → 断言宿主错误日志与 failed 的红）」要的正是这条红线。
- 补法：两条用例——`makeRuntime({ stopPtyById: async () =&gt; null })` 与 `stopPtyById: async () =&gt; { throw … }`，各断言 `createStopRun === 'failed'`、loud console.error 命中、state 仍 running、termination 0。

**P2-2 · 「有界 10 秒」只对 `stopAndWait` 成立；fallback（kill+probe）全程无截止**

- 位置：`src/main/steward/router/router-stop-run.ts:140-141` 注释 + `src/main/runtime/pty-stop-without-pane.ts` fallback 分支 + `src/main/ipc/pty/runtime/operations.ts:100-107`（probe 先 `await startupPromise` 无截止、provider 探测无 timeout 参数）。
- 破坏：spec 承诺 look 一分钟一跳不被一次停止长期占住；老宿主（无 `stopAndWait`、有 `probePtyLiveness`）daemon startup 挂起时，一次无 pane 停止可远超 10s，把整个 pass 拖过 60s 与 P2-3 的合成后果放大。
- 修法：给 fallback 的 `kill+probe` 整体套 `Promise.race` 到同一 `deadlineMs`，超时按 `'unverifiable'` 返回（方向保守，符合三值语义）；若决定不做，至少把注释改成「仅对有 stopAndWait 的宿主有界」。

**P2-3 · look pass 无 single-flight，本 diff 把最坏 pass 时长从秒级抬到分钟级**

- 位置：`src/main/steward/look/look-pass.ts:284-295`（`setInterval` 直接 `void runLookPassOnce`，无重叠闸）+ `:95-138` 顺序 stop。
- 破坏：100 run 上限 × 每个最多 10s（且 'live' 会撤回记录、下个 pass 重试同一 run 的指名停止）。超过 60s 后重叠 pass 堆叠，每个重叠实例都会对同一 stuck run 再烧一次宿主 10s 往返，并挤后当天槽位与分类步骤。账本面经核查是安全的（见下方 sound 清单：check→record 同 turn、dedupe key、分类闸），坏的是宿主侧无谓的重复 kill 请求与排程延迟。
- 修法：一个 `running` 布尔闸，重叠 tick 直接返回；改动三行。

**P3-1 · 三值类型的落点与 spec §6 改动清单不符**

- spec 写「`shared/runtime-terminal-contracts.ts` 加 `RuntimePtyStopVerdict`」；实现在 `src/main/runtime/pty-stop-without-pane.ts:9` 定义，`dispatch-task.ts:7`、`router-stop-run.ts:2` 反向 import main 层。功能无差，但 spec 与代码必须互指得到：要么移类型，要么勘误 spec 一行。

**P3-2 · 有界断言宽到失去判别**

- `router-stop-pty.test.ts` 第一个用例 `toBeLessThan(Date.now() + 30_000)`——实现写 25s 也绿。spec 钉的是 10_000；改成 `+ 11_000` 或 fake clock 精确断言。

**P3-3 · 新测试代码里的字面 `as`**

- `router-stop-pty.test.ts`（names-no-process 用例）`vi.fn(async () =&gt; 'killed' as const)`。仓库红线禁新代码 `as`（同仓 `router-runtime-test-support.ts` 为 `as StopRuntime` 专门挂了 oxlint-disable，可见该 lint 是活的）。改用 `vi.fn&lt;() =&gt; Promise&lt;'killed'&gt;&gt;` 或显式返回类型标注。

**P3-4 · 10_000 与 `kill.ts:25` 的常量是复制不是「同源」**

- `OBSERVED_EXIT_RECORD_WAIT_MS` 未导出，`PANELESS_STOP_WAIT_MS` 另写一份；spec 说「与 kill.ts:25 同源」。要么导出共享，要么注释加交叉指认，防静默漂移。

**P3-5 · 对 spec 一个判断的确认性意见（不改判）**：'live' 撤回记录后，若 SIGTERM 姗姗生效把进程杀掉，run 会被自身的退出结算成 `finished`——「steward 杀掉了它」在账本上不可见。spec 明知且选了这一侧（留下记录会把今后任何正常退出误判成 killed，方向更坏）。判断成立；建议在 §4.9 的 live 条目里把这条已知失真写死一句，免得下个读者当 bug 挖。

## 已查且成立的（给作者的覆盖面清单）

1. **「killed」不可能由不确定折出来**：helper 里 `killed` 只有两个出处——`stopAndWait===true`（背后是 `verifyPtyStopped`→provider 活列表不含该精确 ptyId，`liveness.ts:79+`、`kill.ts:282-303`）或 `probePtyLiveness===false`（契约注释明言 false 仅当拥有方证明缺席，contract 文件 :228-229）。远端/SSH id 在 `operations.ts:97-100` 恒 null → 最多 `unverifiable`，永远不会被折成 killed。router 折叠只对 'killed' 置 `ptyKilled:true`。空 `ptyId`、controller 缺失、kill 拒绝/抛错、`stopAndWait` 抛错全部归 `null` → 保留原 loud refusal 路径。
2. **三值各自落到账本的后果逐一 trace 过**（`stop-and-settle.ts:104-167` × `store-watchdog-writes.ts` × `store-run-writes.ts:304-345`）：killed = 同 turn「retract 全部旧记录 → terminate 写一条」，串行写事务内完成，恰一条 `watchdog-terminated`；run 已终局时 CAS 拒写状态、只补事件、卡片因 `settled:false` 被抑制——「已结算的 run 拿不到第二份终局状态」成立，第二份终局*事件*是设计上明示的（事件记过程事实，不记谁先落笔）。live = 撤回 + 零状态写 + note 照落 + 非 look 走 dedupe 的 stop-unconfirmed 卡。unverifiable = 记录留着、后续任何退出被 `settleRunTo` 修成 failed、期间所有 stopper 被 `watchdogOf` 闸住——单 run 单次击杀、无记录堆积。三值与 A-M5-10 的验收措辞逐字对得上，除 P1-1 的三值通道盲区外。
3. **并发/重入**：三个 stopper（stall、progress、look pass）从 `watchdogOf` 检查到 `recordWatchdogTermination` 落笔全在同一个同步段内（Node 单线程 + 同步串行写），两个重叠 pass/两个定时器不可能对同一 run 都发出停止；跨 timer 的 stop→record 竞态不存在。人工 stop 与新 10s await 窗口的交错只可能造成记录归属噪声，状态由 CAS 钉死，不会双终局。
4. **转发展开完整**：`router-runtime.ts:132-143` 是生产里唯一的 StopRuntime 构造点；runner 三值 stopRun（:158）、look pass（:238）、两个 watchdog（:263）吃的是同一个对象，无通道漏接；`stopPtyById === undefined` 条件展开保「方法不存在=宿主答不了」的老宿主语义，`?.`/`?? Promise.resolve(null)` 使返回 undefined 的怪宿主也落回拒绝。desktop 与 orcad 同经 `OrcaRuntimeWithPtyController` 继承链，跨宿主一致。
5. **测试能红的地方核过判别力**：killed→live 错映射、删 fallback 调用、`stopAndWait` true 后再探测、空 ptyId 指名进程、probe 三分、无 stopAndWait 的 kill+probe 回退、controller 缺失/拒绝/抛错——每条都被至少一个现有断言卡住（除 P2-1 列出的两条）。新测试断言的是事件 kind、状态、计数与宿主日志行，无用户文案断言；生产新代码无 `as`/非空断言（唯一字面 `as` 在测试里，P3-3）。
6. **`stopAndWait` 未带 `keepHistory`** = 终局停止，与 watchdog 击杀语义一致；legacy relay 的可逆停被宿主拒（false）后走探测，不会被折成 killed。

结论：核心裁决通路（helper → 详版折叠 → stop-and-settle）与 spec §4.9 一致且方向保守，没有「把不知道说成已死」的 watchdog 路径；但三值 `createStopRun` 这条人工通道把 spec 最有价值的新行为（对活进程的可信 'live'）折叠成了谎报的 'stopped'——P1-1 修掉并补 A-M5-10 验收行之前，不建议合入。

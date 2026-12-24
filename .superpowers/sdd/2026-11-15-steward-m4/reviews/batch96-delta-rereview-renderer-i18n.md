# 复评报告（delta 轮）：批次 96 评审修复 `7e693307f8..974e054c32`

**评审者**：渲染层 / i18n / 交互状态视角（原评审者，续跑 delta）

**被评提交**：`974e054c32`（HEAD 即该提交；比较基线 `7e693307f8`）

**检出**：`/tmp/b96r2-checkout`（按提交号建的冻结工作树）

**报告时间**：2026-12-24T06:41:53.434Z（原样转存自评审者最终报告）

**方式**：只读代码，未跑测试/构建/typecheck

---

Delta 复核完成（评审对象 `974e054c32`，检出 `/tmp/b96r2-checkout`，工作区干净；全程只读，未跑任何测试）。

## 上轮 6 条逐条判定

**P1-1 卸载清理 + 断言收窄 — 成立（已修）**

- `steward-suggestions-pane.tsx:120-122` 恢复 `return () => { cancelled = true }`；两条链共四个 settle 分支（:86/:92/:101/:114）全部先判 `cancelled`，锚点写 :111 只在 open 成功且未取消分支——瞬挂即卸不再推进 seen 锚点的回归路径已堵死。
- `StewardPage.test.tsx:444` 还原为严格 `expect(harness.api.ui.set).not.toHaveBeenCalled()`，注释改为如实归因（「narrowing once masked a dropped cleanup; review R2-P1」）；提交信息明确撤销上一轮「旧断言被时序暴露」的错误叙述。测试机 35/35 绿为协调者回报，**未跑（只读评审），未独立复测**。

**P2-2 读失败耦合 — 成立（已修）**

- 拆成两条 `Promise.resolve().then(() => 读)` 独立链：方法缺失/同步抛被 deferred 折成 rejection、进各自失败 handler——dismissed 只 `setDismissedRows([])`（:91-95），open 才 `onReadFailed + setRows(null)`（:113-118）。reject 路径与 error-result 路径的隔离语义现在和 :76-80 的注释一致，不再有整面板被读回拖挂或 effect 体内同步抛炸进 React 的口子。

**P3-3 常量双份 — 成立（已修）**

- 单一出处 `src/shared/steward-look-view-types.ts:10`；`store-suggestions.ts:5-7` 从 shared import 并 re-export（既有 `./store-suggestions` 引用方不受影响）；pane :5 从 shared 引值、:217 `maxLength={SUGGESTION_NOTE_MAX}`；全仓 `NOTE_INPUT_MAX` 已 grep 为 0 处。方向合规（main→shared、renderer→shared），store 仍是唯一判定点（:226 trim 后比较）。

**P3-4 zh-Hant — 成立（已修）**：`zh-Hant.json:19065/19067/19068` → 仍要忽略／未能忽略／已忽略 {{count}} 條，与同块 `dismiss="忽略"` 归一；`{{count}}` 拼写正确，JSON 解析过。

**P3-5 ja — 成立（已修）**：`ja.json:18668` → 「提案を閉めることができませんでした。すでに処理された可能性があります。」，变形正确、与 dismiss=閉じる 同词；JSON 解析过。

**P3-6 口径 — 成立（已修）**：设计 §4.10 新增「用词（评审 R2 口径裁决）」条（spec:165），所列 zh「已关闭/仍要关闭」、zh-Hant「已忽略/仍要忽略」、en Dismiss/Dismiss anyway/Dismissed 与三个 locale 实际值逐一对得上。

## 新 effect 是否引入新问题

逐项排查过，无：

- **依赖数组** `[refreshKey, epoch, onReadFailed]` 未变；`cancelled` 为每轮 effect 的局部闭包副本，React 18 StrictMode 双跑时首轮被清理抑制、只落一次锚点写——修复后这一点比改动前更正确。
- **时序**：两链写入不相交的片元状态（rows+锚点 vs dismissedRows），谁先落地互不影响；读发起推迟一个微任务，对 epoch/refreshKey 语义无影响。epoch 重读路径（确认成功→:154 附近 `setEpoch`）沿用同一 effect，清理同样生效。
- **旧遗留核对**：StewardPage.test.tsx 其余两处 scoped 断言（:501/:668 一带）在基线 `d64fc43504` 已存在、非本批产物，不属 delta 范围。
- **约定复查（delta 行）**：无新增断言/非空断言、无 suppression、无 emoji；pane 有效行数 256（`.tsx` max-lines=400，`.oxlintrc.json:192`），不在 max-lines 基线豁免名单，无新增豁免。
- 一个不构成 finding 的如实注记：P2 的隔离语义没有配套新增用例（pane 测试中 `listDismissedSuggestions` 只 mock resolve，reject/缺失方法路径无钉）。属边缘分支回归防护缺口，按仓内「边缘分支不硬写测试」口径登记备查即可，不阻塞。

R2 delta: clean（P0=0 P1=0 P2=0 P3=0）

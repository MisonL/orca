# 评审报告（第一轮）：批次 96 建议的处置说明 `d64fc43504..7e693307f8`

**评审者**：渲染层 / i18n / 交互状态视角（独立 subagent，与存储面互不通气）

**被评提交**：`7e693307f8`（比较基线 `d64fc43504`）

**检出**：`/tmp/b96r-checkout`（按提交号建的冻结工作树）

**报告时间**：2026-12-24T05:05:58.552Z（原样转存自评审者最终报告）

**方式**：只读代码，未跑测试/构建/typecheck

---

评审完成。以下为 R2 报告（评审对象 `7e693307f8`，检出 `/tmp/b96r-checkout`；全程只读，未跑任何测试/构建）。

---

## P1

**1. 读效应的 cancelled 清理被删，卸载后仍推进未读锚点——且断言收窄把这个回归盖住了**

- 位置：`src/renderer/src/components/steward/steward-suggestions-pane.tsx:81-110`（对照旧版：`git show d64fc43504:...` 里同一 effect 有 `return () => { cancelled = true }`，本批 Promise.all 改写后没有了；`cancelled` 现在只在 :82 初始化为 false、在 :88/:103 被读，**永远不会被置真**——死卫兵，是重构误删的强信号）；`src/renderer/src/components/steward/StewardPage.test.tsx:442-446`。
- 失败场景：进入 Steward 时若有待拍板项，§7.1 入口规则把 tab 派生成 `decisions`；建议区只挂在 briefing 分支（`steward-page-body.tsx:104-127` decisions 提前返回、:128-149 briefing 才渲染 pane），首帧 tab='briefing' 时 pane 瞬挂、随即卸载。旧版 cleanup 抑制在途读；新版读落地后照写 :100 的 `ui.set({ stewardSuggestionsSeenAt: Date.now() })`——**人从未看到建议列表，锚点已被推进**，下次进 briefing 的「N 条新建议」少计。同理 refreshKey/epoch 快速连续变化时旧响应可后到覆盖新 rows、并再写一次锚点。旁证：本批把该用例 `expect(ui.set).not.toHaveBeenCalled()` 收窄为只钉 `stewardActiveTab`，注释称锚点写「by design」——锚点在屏上落定后写才是设计（文件头 :20-21 自述），瞬挂卸载后的写正是旧 cleanup 防的那件事，收窄是在迁就回归而不是记录设计。
- 建议：恢复 `return () => { cancelled = true }`；恢复后重跑该用例——若严格断言重新变绿，回滚为严格式；若确因屏上合法写仍触发，保留收窄并把注释改成如实场景。注：收窄形式本身仍守住原意图（tab 落盘被 `objectContaining({stewardActiveTab})` 钉住、正向由 :449「persists the tab the user picks」用例钉住），且与同文件 :502-507 既有 scoped 模式一致——问题只在它被用来兜住一条回归。

## P2

**2. Promise.all 把读回通道的失败耦合进主列表，reject/同步抛路径与同文件注释的隔离语义相反**

- 位置：`steward-suggestions-pane.tsx:83-107`；注释 :97-98 声明「a failed one hides the group, not the list」。
- 失败场景：error-result 路径确实隔离（:98），但 (a) 任一 promise **reject**（如 dev 半热更：新 renderer + 旧 main 未登记 `steward:listDismissedSuggestions`，`ipcRenderer.invoke` 报 No handler registered）→ 整体走 :102-107 `onReadFailed + setRows(null)`，open 列表明明读得到却整段消失、还被计入页面级读失败；(b) 若 preload 也旧、方法不存在，`window.api.steward.listDismissedSuggestions()` 在 effect 体内**同步抛 TypeError**，不进任何 handler，直接炸进 React。同版本构建不可达（已核 `steward-ipc-support.ts:22-33` `withLedger` 把 store 抛出兜成错误对象，故生产主路径安全），定为 P2 而非 P1。
- 建议：两个读各自 `.catch(() => ({ error: … }))` 再 Promise.all（或 `Promise.allSettled` + 形状判定），让 reject 与 error-result 统一落到「只隐藏分组」的注释口径。

## P3

**3. NOTE_INPUT_MAX 双份未走计划定的收敛路径**

- 位置：`steward-suggestions-pane.tsx:33-38`；计划 `docs/superpowers/plans/2026-12-24-steward-suggestion-resolution-note.md:167-168` 写明「定为：view-types 里再导出该常量——若 Task 3 未放则回 Task 3 补」。已核 `steward-look-view-types.ts` 未导出该常量、Task 4 未回补，取了 fallback（本地 500 + 注释）。注释已写清「store holds the only verdict」「the number rides twice」，且已核 `store-suggestions.ts:16` = 500、:223 trim 后判长度，行为无险；store 唯一判定点成立。
- 建议：把常量定义挪进 shared（store 反向引 shared 是正方向），或在计划/台账补记「采用 fallback 分支」的裁决，别让「回 Task 3 补」悬着。

**4. zh-Hant 块内动词分裂**

- 位置：`src/renderer/src/i18n/locales/zh-Hant.json:19063/19065/19068`：同一块 `dismiss="忽略"`，但 `dismissConfirm="仍要關閉"`、`dismissedTitle="已關閉…"`。触发按钮说「忽略」、确认按钮说「關閉」，是同流程内的自相矛盾（zh/ja/ko 各语言内部均一致）。建议：zh-Hant 新键统一随「忽略」（仍要忽略／已忽略 N 則）。

**5. ja 敬体动词变形错误**

- 位置：`src/renderer/src/i18n/locales/ja.json:18668`：「提案を閉じできませんでした」为误变形（可能形应为 閉じられませんでした／閉めることができませんでした）。文案缺陷，按 P3 清零口径修。

**6. 「已忽略 vs 已关闭」口径裁决（附台账建议）**

- 设计稿 §4.10（`docs/superpowers/specs/...md:166,183`）写「已忽略」「确认忽略」，实现随 zh.json 既有 `dismiss="关闭"` 走「已关闭/仍要关闭」。**判：改设计稿口径注记，不改实现**——产品既有术语表一致优先于设计稿逐字吻合，语义无差、英文面（Dismiss/Dismiss anyway/Dismissed）本来就以既有 dismiss 词根延伸；组件头注释 :14-18 已用「已关闭」自洽。建议在 §4.10 或第九十六批台账补一句用词裁决，防后来者按设计稿字面「改回去」。计入 P3（文档对齐项）。

---

## 核过、无发现的面

- **面 1 状态机四路径**：切行 `openDismiss:116-120` 三态全重置（A 展开时点 B 的忽略，B 干净展开、输入清空）；确认成功 :139-141 收起 + epoch 重读（重读后 dismissed 行即入分组）；被拒 :133-137/:143 保持展开、noteText 保留、`dismissFailed` 文案出现（用例 :148-155 钉住）；取消 :122-126 三态清、零写。`dismissRefused` 成功路径不清——但唯一可见入口是展开分支且所有 open 路径必重置，不可见残留，判可。maxLength=500 与 store 一致，注释写明 store 唯一判定。**「已关闭」分组**：空列表 `length===0` 整组缺席 :249、收起不渲染正文 :262、展开 title/理由（`resolutionNote === ''` 不显示 :267）/时刻齐。**时刻回退**：`resolvedAt ?? createdAt`（:271）无 1970/NaN 路径——store 映射 `row.resolvedAt == null ? null : Number(row.resolvedAt)`（`store-suggestions.ts:348`，非 `Number(null)`=0 陷阱）、createdAt 列 NOT NULL、dismissed 行必有 resolvedAt（历史 dismiss 也写）；`formatLedgerTime`（`steward-ledger-model.ts:170-172`）对 Invalid Date 也只输出文本不抛。
- **面 2 回归**：锚点仍是每次成功读后写一次（:100，与旧行为同形）；空文案 :175-181 在（用例保留）；start 一步直发 :147-158 与旧逐字节一致（diff 未触碰）；onReadFailed + `rows===null` 渲 null 的主路径保留（耦合变化见 P2）。
- **面 3 mocks**：全仓 grep 挂载 StewardPage/Body 的测试双——StewardPage.test、StewardPage.remote.test、steward-decisions-pane.test、steward-ledger-pane.test 四件 + pane 自测均已补 `listDismissedSuggestions`，其余 mock `steward:` 的 10 个文件不渲染建议区（已逐个排除 steward-message-composer 仅注释提及），齐全。
- **面 4 i18n**：11 文件 node 解析全 JSON 合法；`suggestions` 块恰新增 5 键、无缺无多；唯一带插值的新键 `dismissedTitle` 的 `{{count}}` 拼写逐文件核对无误（unread 未动）；组件 5 处默认英文与 en.json 逐字一致。
- **面 5 约定**：新渲染层代码无类型断言/非空断言（唯一 `as const` 在测试 fixture `steward-suggestions-pane.test.tsx:DISMISSED_ROW`，与同文件既有 ROW 同模式，属沿用非新增违例）；无新增 suppression；无 emoji；import 仅 `../../../../shared/...` 与同目录（无 src/main 反向引用，:36 注释反而写明此界）；文件 281 行（去空行/注释远低于 300 预算，未拆文件合规）；无新增纯文案测试（新用例均以 label 为选择器断言调用数/存在性，行为测试）。

## 未核

- vitest / oxlint / oxfmt / check-changed-code-quality / max-lines-ratchet 未跑（只读评审 + 本机禁重活），以上为静态核对；宿主验证结果以批次台账为准，未独立复核。
- P1 的瞬挂时序由代码路径（body 分支、初始 tab、effect 依赖）+ 本批断言修改这一既成事实推出，未实测复现；结论按此推理链给出，恢复 cleanup 后以测试为准。

R2: needs fixes（P0=0 P1=1 P2=1 P3=4）

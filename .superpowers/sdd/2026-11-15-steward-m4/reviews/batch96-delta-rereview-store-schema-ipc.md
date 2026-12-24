# 复评报告（delta 轮）：批次 96 评审修复 `7e693307f8..974e054c32`

**评审者**：存储 / 迁移 / IPC 契约视角（原评审者，续跑 delta）

**被评提交**：`974e054c32`（HEAD 即该提交；比较基线 `7e693307f8`）

**检出**：`/tmp/b96r2-checkout`（按提交号建的冻结工作树）

**报告时间**：2026-12-24T06:40:29.305Z（原样转存自评审者最终报告）

**方式**：只读代码，未跑测试/构建/typecheck

---

R1 delta 复核完成（冻结检出 `/tmp/b96r2-checkout`，HEAD = `974e054c32`，工作区干净；基线 `7e693307f8` 为其父，祖先关系成立；只读，未跑测试或构建）。

## 上一轮 3 条 finding 的处置

### P1-1 CHANNELS 漏登记 — 成立（已修）

- `/tmp/b96r2-checkout/src/main/ipc/steward-test-support.ts:66-67`：CHANNELS 已补 `'steward:listDismissedSuggestions'`（带 §4.10 注释）。与 `steward-look.ts:152` 注册的通道名逐字一致；`steward.test.ts:20` 的精确集合断言自此两边维度对齐（此前 26 对 25 必红）。协调者报告测试机实跑 34/34 绿；静态核对与之一致。

### P2-1 迁移判别缺红 — 成立（已修，两条腿都落地）

- ① 设计稿 `/tmp/b96r2-checkout/docs/superpowers/specs/2026-12-08-steward-m5-look-around-design.md` §5 A-M5-11 已如实更正：删去「删任一 tier 追加 → 红」的假承诺，改记由 `Record<UpgradeSource, …>` 穷尽类型守（删键 tsc 报错）；保留「删 `14:` 条目 → 迁移两条用例红」——静态可验：缺条目时 `open-ledger.ts:119` 的 stamp 白名单拒开使 v15 测试 2 红，`applyMigrationSteps(db, 14)` 使测试 3 红（Record 无 14 键，tsc 亦报）。§4.10 正文的「1..13 每个 tier 追加」要求未删，只是判据改到类型层，口径自洽。
- ② `store-schema-v15.test.ts:96-116` 新用例 "refuses a file stamped v15 that lost the note column"：fresh 建库（stamp 15）→ `DROP COLUMN resolutionNote`（列不在任何索引/PK 里，DROP 可执行，与既有 `createV14Ledger` 同手法）→ `openLedger` 走 `inspectLedger` 的 `missingColumns`（open-ledger.ts:144-149）抛 `steward_ledger_unreadable`，cause 为 `ledger is stamped v15 but lacks steward_suggestions.resolutionNote`，断言 `toBe('steward_ledger_unreadable')` + `toContain('steward_suggestions.resolutionNote')` 均命中。**删 `LEDGER_TABLE_COLUMNS` 的 `resolutionNote` 登记 → `missingColumns` 不再报该列 → `openLedger` 不抛 → `thrown=null` → `String(null)='null'` 断言红**，正中我指出的场景。用例与设计稿新判别一字对得上。

### P3-1 `note: undefined` 被运行期拒 — 成立（已修）

- `/tmp/b96r2-checkout/src/main/ipc/steward-look.ts:81-87`：改 early-return + `!('note' in value) || value.note === undefined || typeof value.note === 'string'`。四态核对：缺键 ✓ 收、`note: undefined` ✓ 收、string ✓ 收、**`note: null` 拒**（`=== undefined` 为假、`typeof null` 为 `'object'`）、数字/对象拒（既有 `note: 7` 用例仍钉）——没有放过不该放的形状。
- 新用例 `/tmp/b96r2-checkout/src/main/ipc/steward-look.test.ts:198-209` "reads an explicit undefined note as no note at all"：对象带 `note` 键、值为 undefined 直传 handler（正是 structured clone 之后的形态），断言 `{ ok: true }` 且 open 列表清空——删掉新分支即红。

## delta 新引入问题排查（P0–P3）：无

- **常量上移**（`SUGGESTION_NOTE_MAX` 移至 `src/shared/steward-look-view-types.ts:10`，store 再导出）：两端相对路径算对（`src/main/steward/ledger` → `../../../shared/…`；pane → `../../../../shared/…`）；shared 文件只有一条 `import type`，无运行期环；`store-suggestions.test.ts` 经 re-export 仍可取；pane 的 `maxLength` 由字面量 500 换同值常量，行为不变；renderer 从 shared 取值导入有既有先例。
- **pane 读解耦与 cleanup**（`steward-suggestions-pane.tsx:75-124`）：`cancelled` 守卫现在真有 `return () => { cancelled = true }` 武装（旧版声明了但无 cleanup，正是 R2-P1 的根因）；两条链错误路径语义与旧版一致（open 失败 → `onReadFailed` + `rows=null`；dismissed 失败只隐组不空表）；同步抛错被 `Promise.resolve().then` 转为 rejection，比旧 `Promise.all` 数组求值更稳，无回归。
- **设计稿/i18n**：§4.10 新增用词裁决段、ja/zh-Hant 文案微调，无契约或代码影响。
- **红线**：delta 新增行无 lint suppression、无 `as` 型断言/非空断言（仅既有 `as const`）、无 emoji；行数均在限内（store-suggestions 约 280/300、steward-look 约 175/300、shared 约 35/300、两个测试 330 与 117/800、pane 约 256/400）。

## 未核项

- 各用例实跑红绿未亲验（任务禁跑测试）；上述红绿均为静态推理，证据链已给。协调者转述的 steward.test.ts 34/34 绿未复跑核验。
- 渲染层交互行为（R2 面）不在本面，仅从其对本面契约无影响的角度扫过。

R1 delta: clean（P0=0 P1=0 P2=0 P3=0）

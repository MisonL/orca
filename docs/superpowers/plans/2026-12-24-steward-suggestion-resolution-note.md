# Steward 建议的处置说明（schema v15）— 实现计划

> **状态（2026-12-24）：已执行完毕并收口。** 第九十六批行内执行（提交 `10aec6c97c..974e054c32`，台账与评审报告见 `.superpowers/sdd/2026-11-15-steward-m4/`）；下方复选框按仓库惯例不逐条回勾，以台账与 git 历史为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task (this run executes inline). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让人驳回 look 建议时能附一句「为什么不」，落进账本（v15 加列 `resolutionNote`），并能在建议区读回。

**Architecture:** 沿 v14 加性迁移的既有形状：一个纯列步（`addMissingColumns` 探测），store 是唯一判定点（长度、trim、open-only），IPC 只校形状并映射判别，渲染层把「忽略」从一键改成展开确认（输入框即理由、可留空），另加一个默认收起的「已忽略」分组作读回。不动窗口语义、状态机、远端面。

**Spec:** `docs/superpowers/specs/2026-12-08-steward-m5-look-around-design.md` §4.10（D-M5-11，已随提交 `10aec6c97c` 入稿；验收 A-M5-11）

**台账：** 沿用程序级台账 `.superpowers/sdd/2026-11-15-steward-m4/progress.md`，本计划记为**第九十六批**。

## Global Constraints

- 新代码禁用 `as` 与非空断言；确需断言按仓内 `// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY:` 写法。
- 不写文案测试；oxfmt/oxlint 为格式与静态口径；`max-lines` 300（skipBlankLines+skipComments），`check:max-lines-ratchet` 不得新增豁免。
- vitest 单 worker；跑测试只在宿主上进行（本机不跑重活）——本批一律用测试机 `qdm@10.0.91.217`；全量 `pnpm tc:node` 只在 172.16.81.190 可达时跑，不可达记「未跑」，不换机器。
- 提交信息中文正文 + `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`；`docs` 与 `.superpowers` 被 gitignore，需 `git add -f`。
- 迁移只加列不改旧行；`suggestForRun` 的窗口/唯一索引/每轮 3 条、`markSuggestionStarted`、`expireSuggestions`、未读锚点一行不改。
- secret-like 闸门**不**扩到 `resolutionNote`（§4.10 写死的界），实现处留一句注释指向决策号。

### 已核的落点（Task 1–4 直接引用）

- `schema.ts:9` `LEDGER_SCHEMA_VERSION = 14`；`MigrationStep`/`LedgerColumn` 在其下。
- `migration-steps.ts:19` `UpgradeSource = 1|…|13`；`:138` `13: MIGRATE_V13_TO_V14_STEPS`；1..13 每 tier 末尾都是 `...MIGRATE_V13_TO_V14_STEPS`。
- `schema-v14-tables.ts:17` 建表 DDL 末列是 `updatedAt`；`CREATE_LEDGER_SQL`（`schema.ts:192`）原样引入 `V14_TABLE_DDL`。
- `schema-columns.ts:46` `steward_suggestions` 列清单（fresh 与 stamped 校验共用）。
- `store-suggestions.ts`：`ROW_COLUMNS`（:24）、`SuggestionRow`（:42）、`StewardSuggestionStore.dismissSuggestion`（:77 声明、:180 实现）、`listSuggestions`（:168）。
- `steward-look.ts`：`toSuggestionView`（:37）、`isTargetArgs`（:61）、dismiss handler（:114-128）。
- `steward-look-view-types.ts`：`StewardSuggestionView`、`StewardSuggestionTargetArgs`、list args/result。
- preload：`steward-api.ts:99-102`、`steward-bridge.ts:83-84`。
- 渲染：`steward-suggestions-pane.tsx`（dismiss 直发写在 :95-100），i18n 块 `auto.components.steward.steward.suggestions`（en.json :19638）。
- `store-schema-v14.test.ts` 钉着两处会被本批改到的事实：`is version 14`（:61）与 fresh 建表列清单（:103 附近）。

---

### Task 1: schema v15 — 列、迁移步、登记与测试

**Files:**

- Modify: `src/main/steward/ledger/schema.ts`（`LEDGER_SCHEMA_VERSION = 15`）
- Modify: `src/main/steward/ledger/schema-v14-tables.ts`（DDL 尾列加 `resolutionNote TEXT NOT NULL DEFAULT ''`）
- Create: `src/main/steward/ledger/migrate-v14-to-v15.ts`
- Modify: `src/main/steward/ledger/migration-steps.ts`（`UpgradeSource` 加 `14`；1..13 各 tier 末尾追加；新增 `14:` 条目）
- Modify: `src/main/steward/ledger/schema-columns.ts`（该表清单尾加 `'resolutionNote'`）
- Modify: `src/main/steward/ledger/store-schema-v14.test.ts`（去掉 `is version 14`；fresh 列清单加列）
- Create: `src/main/steward/ledger/store-schema-v15.test.ts`

**Interfaces:**

- Produces: 账本列 `steward_suggestions.resolutionNote TEXT NOT NULL DEFAULT ''`；`MIGRATE_V14_TO_V15_STEPS: readonly MigrationStep[]`。

- [ ] **Step 1: 写红的 `store-schema-v15.test.ts`**，三条用例（fixture 构造仿 v14 测试的 `createV13Ledger`，但**必须用 `ALTER TABLE steward_suggestions DROP COLUMN resolutionNote` + `PRAGMA user_version = 14` 造出真 v14 形态**——不能拿当前 fresh DDL 盖章，否则列已在、测的是空气）：
  - `is version 15` → `expect(LEDGER_SCHEMA_VERSION).toBe(15)`。
  - `opens a v14 file by adding the column, with old rows reading the empty note` → 先 seed 一条建议（不含新列的 INSERT 用显式列名），`openLedger` 后 `PRAGMA table_info` 含 `resolutionNote`，`store.listDismissedSuggestions` 尚不测（Task 2 才有方法），此条只按裸 SQL 读旧行 `resolutionNote === ''`；断言 stamp 已是 `LEDGER_SCHEMA_VERSION`。
  - `re-upgrading a file that already has the column changes nothing` → 升级完成后再手写同列一步直接 `applyMigrationSteps(db, 14)`（从 `open-ledger.ts:288` 引）不抛、行不减、列不重。
- [ ] **Step 2: 跑红**

```bash
pnpm vitest run src/main/steward/ledger/store-schema-v15.test.ts --reporter=basic > /tmp/b96-schema-red.log 2>&1; echo "exit=$?"
```

Expected: 失败为「LEDGER_SCHEMA_VERSION 是 14 / 列不存在」，不是断言写错。（测试命令一律在测试机跑，本机不跑。）

- [ ] **Step 3: 实现**：版本 bump、DDL 尾列、`migrate-v14-to-v15.ts`（文件头注释按 v13→v14 同风格：一步加性列、探测先行、重跑 no-op）、`migration-steps.ts` 四处登记、`schema-columns.ts` 加列。
- [ ] **Step 4: 改 v14 测试**：删 `is version 14` 用例（版本钉归 v15）；fresh 建表列清单期望在 `'updatedAt'` 后追加 `'resolutionNote'`（`steward_tasks.source` 的先例：fresh DDL 描述的是现行形状，不是历史快照）。
- [ ] **Step 5: 跑绿 + 回归** `pnpm vitest run src/main/steward/ledger/store-schema` 全绿（v8..v15 各 schema 测试一起）。
- [ ] **Step 6: 提交** `feat(steward): 账本 v15 — 建议表加处置说明列`

---

### Task 2: store — 驳回带理由、判长度、已忽略读回

**Files:**

- Modify: `src/main/steward/ledger/store-suggestions.ts`
- Modify: `src/main/steward/ledger/store-suggestions.test.ts`

**Interfaces:**

- Consumes: Task 1 的列。
- Produces:

```ts
export const SUGGESTION_NOTE_MAX = 500
/** 判别式：`not-open` 是行不在/已非 open；`note-too-long` 是拒写、行仍 open。 */
export type StewardDismissResult =
  | { dismissed: true }
  | { dismissed: false; reason: 'not-open' | 'note-too-long' }

// StewardSuggestionStore / SerializedSuggestionWriter
dismissSuggestion(projectId: string, id: number, now: number, note: string): StewardDismissResult
listDismissedSuggestions(projectId: string, limit: number): SuggestionRow[]
// SuggestionRow / ROW_COLUMNS 加 `resolutionNote: string`
```

- [ ] **Step 1: 写红的用例**（追加到 `store-suggestions.test.ts`，命名与断言逐条钉）：
  - `dismisses with a note and stores it trimmed` → 理由前后带空白入库为 trim 后原样；行 status/resolvedAt/resolutionNote 同事务落。
  - `stores an all-blank note as the empty string and still dismisses` → `{ dismissed: true }` 且列值 `''`。
  - `refuses an over-long note and leaves the row open` → 501 字（trim 后仍超）→ `{ dismissed: false, reason: 'note-too-long' }`，行仍 open、`resolvedAt` 仍 NULL、`updatedAt` 不变（判别：改成截断落库 → 「仍 open」红）。
  - `keeps the first note when dismissing an already-dismissed row` → 二次驳回 `not-open`，旧理由不被改写。
  - `lists dismissed rows newest-resolved first, capped, open rows excluded` → seed 3 dismissed + 1 open，`listDismissedSuggestions('p1', 2)` 得 resolvedAt 新的两条；空理由行读出 `''`。
  - `a dismissed row with a note still holds the 30-day window` → 复用 :120 用例形状，带理由驳回后第 30 天 `dismissed-window` 拒、第 31 天放行。
- [ ] **Step 2: 跑红** `pnpm vitest run src/main/steward/ledger/store-suggestions.test.ts`，Expected: 新用例因签名/列缺失失败。
- [ ] **Step 3: 实现**：`ROW_COLUMNS` 尾加 `resolutionNote`；`toSuggestionRow` 读列（`String(row.resolutionNote)`——迁移后列 NOT NULL，无 NULL 形态）；`dismissSuggestion` 内**先判长度后落库**（trim → `note.length > SUGGESTION_NOTE_MAX` → 直接返回 `note-too-long`，不开 UPDATE）；open-only UPDATE 带 `resolutionNote = ?`，`changes===1 → { dismissed: true }` 否则 `not-open`；`listDismissedSuggestions` 按 `status = 'dismissed' ORDER BY resolvedAt DESC, id DESC LIMIT ?`。`resolutionNote` 处注释一句：secret-like 不覆盖它，理由是人自有输入，指向 §4.10（D-M5-11），防后来者"补齐"闸门。
- [ ] **Step 4: 跑绿**；:120/:158/:170/:179/:189 既有用例一行不改全绿（返回形状变了的是被测调用——`dismissSuggestion(..., '')` 处按新判别更新断言属本批改动的应有之义，改断言前核对原断言语义不变）。
- [ ] **Step 5: 提交** `feat(steward): 建议驳回可附处置说明，store 判长度并留已忽略读口`

---

### Task 3: 视图 + IPC + preload — 新通道与判别映射

**Files:**

- Modify: `src/shared/steward-look-view-types.ts`
- Modify: `src/main/ipc/steward-look.ts`
- Modify: `src/main/ipc/steward-look.test.ts`
- Modify: `src/preload/api/steward-api.ts`、`src/preload/api/steward-bridge.ts`

**Interfaces:**

- Consumes: Task 2 的 `StewardDismissResult`、`listDismissedSuggestions`、`SUGGESTION_NOTE_MAX`。
- Produces:

```ts
// steward-look-view-types.ts
StewardSuggestionView += resolutionNote: string; resolvedAt: number | null
export type StewardDismissSuggestionArgs = StewardSuggestionTargetArgs & { note?: string }
export type StewardListDismissedSuggestionsArgs = { projectId?: string }
export type StewardListDismissedSuggestionsResult =
  { suggestions: StewardSuggestionView[] } | StewardError
// preload
dismissSuggestion: (args: StewardDismissSuggestionArgs) => Promise<StewardWriteResult>
listDismissedSuggestions: (args?: StewardListDismissedSuggestionsArgs) => Promise<StewardListDismissedSuggestionsResult>
```

- [ ] **Step 1: 写红的 IPC 用例**：
  - dismiss 用例改造 + 新增：`note` 非 string（给了 `7`）→ `steward_invalid_input`（形状在 IPC 判，长度不在——判别：在 IPC 复制一份 500 判 → 该用例仍绿但 `steward-suggest.ts:83` 的「一个输入只裁一次」被破，评审面）；`store 答 note-too-long → steward_invalid_input`（判别：错映射成 `steward_suggestion_not_found` → 红，人说不出为什么没驳掉）；`not-open → steward_suggestion_not_found`（今天的第二次驳回用例改钉这一映射）。
  - `lists dismissed suggestions newest first and caps the merged cross-project answer at ten` → 两项目各 seed 6 条 dismissed，不传 projectId → 恰 10 条、`resolvedAt` 降序；传 `p1` → 只含 p1。
  - 视图钉住：list 出的 open 行对象 `toEqual` 全字段（含 `resolutionNote: ''`、`resolvedAt: null`）。
- [ ] **Step 2: 跑红** `pnpm vitest run src/main/ipc/steward-look.test.ts`。
- [ ] **Step 3: 实现**：`toSuggestionView` 补两字段；`isDismissArgs` 新谓词（复用 `isTargetArgs` 再判 `note`）；dismiss handler 传 `args.note ?? ''`、按判别映射错误码；新通道 `steward:listDismissedSuggestions`，`const DISMISSED_LIST_LIMIT = 10`（模块级），跨项目 flatMap → `resolvedAt DESC, id DESC` 归并 → `slice(0, DISMISSED_LIST_LIMIT)`；preload api/bridge 各加一方法、dismiss 参数类型换 `StewardDismissSuggestionArgs`。远端面不动（`orcad` 不登记，§6.2 边界照旧）。
- [ ] **Step 4: 跑绿**；`steward-look.test.ts` 其余用例不改语义（lookStatus/clearPause/start 原样）。
- [ ] **Step 5: 提交** `feat(steward): 处置说明上到 IPC 与 preload — 判别映射与已忽略读口`

---

### Task 4: 建议区 UI — 展开确认与「已忽略」分组 + i18n

**Files:**

- Modify: `src/renderer/src/components/steward/steward-suggestions-pane.tsx`（超行数预算则把分组拆 `steward-suggestions-dismissed.tsx`）
- Modify: `src/renderer/src/components/steward/steward-suggestions-pane.test.tsx`
- Modify: 11 个 locale 的 `…steward.suggestions` 块

**Interfaces:**

- Consumes: Task 3 的 `dismissSuggestion(args 带 note)`、`listDismissedSuggestions`。
- Produces: 无新导出（组件行为即接口）。

- [ ] **Step 1: 写红的 pane 用例**（mock 里补 `listDismissedSuggestions`，默认回 `{ suggestions: [] }`；ROW 补 `resolutionNote: ''`、`resolvedAt: null`）：
  - `expands the dismiss row instead of writing` → 点「Dismiss」后 `dismissSuggestion` 调用数 0、输入框出现（判别：删展开态直接写 → 红）。
  - `confirms with an empty note and dismisses` → 展开后空输入点确认 → `toHaveBeenCalledWith({ projectId:'p1', id:7, note: '' })`、成功后重读。
  - `sends a typed note unchanged` → textarea 输入文本 → 上送 `note: 'already shipped'`。
  - `cancel writes nothing and collapses` → 取消后 `dismissSuggestion` 调用数 0 且输入框消失。
  - `shows dismissed rows with their notes under a collapsed group` → mock 回两条 dismissed（一条带理由一条空）→ 收起态不渲染理由正文；点开展示理由与 title，空理由行无正文节点；dismissed 为空数组 → 整组缺席（连标题都没有）。
- [ ] **Step 2: 跑红** `pnpm vitest run src/renderer/src/components/steward/steward-suggestions-pane.test.tsx`。
- [ ] **Step 3: 实现**：`dismissTarget: number | null` + `noteText: string` + `dismissError: boolean` 三个局部状态；展开行 textarea（`maxLength={SUGGESTION_NOTE_MAX}`——注意共享常量从 `steward-look-view-types` 引不动就本地常量 500 写注释对齐 store 侧，二选一在实现时按 import 方向定，store 常量属 main 层，渲染层不该反向引，**定为：view-types 里再导出该常量**——若 Task 3 未放则回 Task 3 补）；确认走 `dismissSuggestion({ projectId, id, note: noteText })`，`ok` 才 epoch+1 收起，error 显示一行拒绝文案；「已忽略」分组在 open 列表之后，本地 `expanded` 布尔控制，数据与 open 列表同一个 effect 读。样式沿用卡片现有 class 档位（`text-[11px] text-muted-foreground` 一档），不加新颜色。
- [ ] **Step 4: i18n ×11**：新增键 `dismissNotePlaceholder`、`dismissConfirm`、`dismissCancel`、`dismissFailed`、`dismissedTitle`（含 `{{count}}`）；zh/en 起稿，其余 9 语按 batch-M5 i18n 收口的既有译法风格补齐；不写文案测试。
- [ ] **Step 5: 跑绿 + 相关目录回归** `pnpm vitest run src/renderer/src/components/steward`（含 StewardPage 系用例——若其 mock 缺新方法按 fixture 补，不改断言语义）。
- [ ] **Step 6: 静态** `oxlint`/`oxfmt` 改动文件 0 问题；`check-changed-code-quality.mjs` 新行 0；`pnpm check:max-lines-ratchet` 无新增豁免。
- [ ] **Step 7: 提交** `feat(steward): 建议区驳回展开确认与「已忽略」分组`

---

### Task 5: 变异、真账升级实证、独立评审、收口

- [ ] **Step 1: 变异**（先证落盘再动手，逐条点名期望红）：
  - M-a `migration-steps.ts` 的 `14:` 条目删掉 → v15 迁移用例红。
  - M-b store 里 `note-too-long` 改为截断落库 → 「行保持 open」用例红。
  - M-c IPC 把 `note-too-long` 映射成 `SUGGESTION_NOT_FOUND` → 映射用例红。
  - M-d pane 点「忽略」直发写 → 「调用数 0」用例红。
- [ ] **Step 2: 宿主验证**（一律测试机 `qdm@10.0.91.217`）：`src/main/steward` 全目录 + `src/main/ipc/steward-look.test.ts` + `src/renderer/src/components/steward` + 11 locale JSON 合法性；`bun check` 改动子集；oxlint/oxfmt；changed-quality。全量 `pnpm tc:node`：172.16.81.190 可达就跑，不可达记「未跑」，不换机器。
- [ ] **Step 3: 真账升级实证**（本批的端到端判别——v14 真文件在 v15 下开得了）：备份 `~/Library/Application Support/orca/steward-ledger.db`(+wal) 到 `/tmp/rehearse96/` → 重启 dev 实例（复用批次九十五配方：`kill -TERM` runner pid，heredoc `nohup node config/scripts/run-electron-vite-dev.mjs`）→ boot 正常、`sqlite3 "file:…?mode=ro"` 核 `PRAGMA user_version = 15` 且 `steward_suggestions` 列存在、既有行 `resolutionNote=''` → 在界面上对一条真建议走一次「忽略 + 理由」，裸 SQL 读回该行的 `status='dismissed'` 与理由原文；再驳同键旧行读回旧理由不被改写。收尾：实例健康、无 `a look pass failed` 新增。
- [ ] **Step 4: 独立评审**：按 §13 两路独立评审（Codex 优先，渠道不可用换 Claude/dsh 并记录换人）；被评稿冻结提交号在评审记录里登记；分级 P0~P3 循环到清零，不修的写成裁决入台账。
- [ ] **Step 5: 台账**：`progress.md` 追加「第九十六批」：动因（SDD 台账记过的缺口）、四任务落地提交号、验证命令与结果、真账升级实证记录、评审轮次与清零、推送行。
- [ ] **Step 6: 收口**：`git push origin feat/steward-m4`（普通推）；本地 `main` 快进；测试机 `deploy-20261214b` 分支追加部署提交并重启 dev 实例（沿批次九十五惯例）；`/tmp/rehearse96` 保留作恢复点并入台账。

## Review Focus

评审最可能挑、而单测不一定覆盖的：

1. **v14 fixture 的真伪**：`store-schema-v15.test.ts` 若拿当前 fresh DDL 盖章当 v14，「迁移加列」测的是空气——判别点必须核 `DROP COLUMN` 构造。
2. **长度只裁一次**：store 是唯一判定点；IPC 出现第二份 `> 500` 判断即为破界（形状归 IPC，语义归 store）。
3. **note-too-long 与 not-open 的映射不能互换**：前者人必须被告知「没驳掉、行还在」；后者才是行没了。
4. **展开确认没有把写吞掉的路径**：确认后失败（如 stale 行）输入区要可见、要能重试，不能静默收起假装成功。
5. **窗口语义回归**：带理由的驳回仍是 `status='dismissed' + resolvedAt`，第 30/31 天行为不变；`listDismissedSuggestions` 不得把 started/expired 混进来。

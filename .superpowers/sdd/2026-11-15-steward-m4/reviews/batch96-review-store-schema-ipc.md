# 评审报告（第一轮）：批次 96 建议的处置说明 `d64fc43504..7e693307f8`

**评审者**：存储 / 迁移 / IPC 契约视角（独立 subagent，与渲染面互不通气）

**被评提交**：`7e693307f8`（比较基线 `d64fc43504`）

**检出**：`/tmp/b96r-checkout`（按提交号建的冻结工作树）

**报告时间**：2026-12-24T05:07:23.024Z（原样转存自评审者最终报告）

**方式**：只读代码，未跑测试/构建/typecheck

---

评审完成。以下是 R1（正确性与回归面）报告。

## 评审基线核对

- 检出 `/tmp/b96r-checkout`，HEAD = `7e693307f8`，`git status --porcelain` 为空；比较基线 `d64fc43504`。全程只读，未跑任何测试/构建。

## Findings

### P1-1 CHANNELS 登记表漏了新通道，通道全集断言必红

- **位置**：`/tmp/b96r-checkout/src/main/ipc/steward-test-support.ts:40-67`（列表止于 `'steward:clearLookAroundPause'`）；消费方 `/tmp/b96r-checkout/src/main/ipc/steward.test.ts:20`。
- **失败场景**：`steward.test.ts` 的 "registers every steward channel by its exact name" 跑 `loadHandlers()` → `registerStewardHandlers()`（`steward.ts:279` 调用 `registerStewardLookHandlers()`）→ `steward-look.ts:152` 注册 `steward:listDismissedSuggestions`。该通道不在 `CHANNELS` 里（本 diff 未动 test-support），精确集合断言 `toEqual` 拿到 26 对 25 → 此提交下 CI 必红。
- **修法**：在 CHANNELS 的 M5 §4.6/§4.7 注释段加 `'steward:listDismissedSuggestions'`。计划文档（197 行）未提 test-support，属计划本身漏项。

### P2-1 A-M5-11 的两个迁移判别点没有真实能红的用例

- **位置**：`/tmp/b96r-checkout/src/main/steward/ledger/store-schema-v15.test.ts`（全文 125 行）、`/tmp/b96r-checkout/src/main/steward/ledger/store-schema.test.ts:569`。
- **失败场景（推理，未跑）**：
  - 「删 1..13 任一 tier 末尾的 v15 追加 → 红」不成立：这些 tier 的文件里 `steward_suggestions` 表由 `V14_TABLE_DDL`（已带列）新建，v15 列步本就只能 no-op，删追加后终态形状完全相同，全部用例仍绿——`store-schema-v14.test.ts` 的 exact-columns 断言走的就是这条路径，挡不住。
  - 「删 `LEDGER_TABLE_COLUMNS` 的 `resolutionNote` 登记 → stamp 校验红」不成立：现存的「stamped 却缺列 → unreadable」用例只钉 `steward_runs.worktree_id`（store-schema.test.ts:569-592），v15 测试文件没有「fresh 后 DROP COLUMN 但仍 stamp 15」的用例。删登记后，缺列的 stamped-15 文件会以 ready 打开、运行期逐查询报错——正是探针要挡的场景。
  - （对照：抽查的「删 `14:` 条目」确有红——`store-schema-v15.test.ts:66` 用 `createV14Ledger` 后 `openLedger`，缺条目会命中 `open-ledger.ts:119` 的 stamp 白名单拒开；`Record<UpgradeSource,…>` 全键性也会让 tsc 报错。这条判别成立。）
- **修法**：在 `store-schema-v15.test.ts` 补一条：fresh 建库 → `DROP COLUMN resolutionNote`（stamp 保持 15）→ `openLedger` 期望 `steward_ledger_unreadable` 且 cause 含 `steward_suggestions.resolutionNote`；tier 追加点若按现 DDL 确实测不出，就如实改设计 §5 的判别口径，别留假承诺。

### P3-1 `note?: string` 的显式 undefined 会被运行时拒

- **位置**：`/tmp/b96r-checkout/src/main/ipc/steward-look.ts:82`；类型 `/tmp/b96r-checkout/src/shared/steward-look-view-types.ts:42`。
- **失败场景**：类型允许 `dismissSuggestion({ projectId, id, note: maybeUndefined })` 通过编译；structured clone 会保留 `note: undefined` 键，`'note' in value` 为真而 `typeof undefined !== 'string'` → 返回 `steward_invalid_input`。声明合法、运行时拒绝，两处口径打架。当前 pane 恒传字符串（`steward-suggestions-pane.tsx:130`），无现实触发点。
- **修法**：谓词改 `value.note === undefined || typeof value.note === 'string'`，或类型去 `?` 语义改为必填 `note: string`。

## 核过、无发现的面

1. **schema v15 迁移完备性**：`UpgradeSource` 加 14（migration-steps.ts:23）；1..13 每层末尾逐条核对均追加 `...MIGRATE_V14_TO_V15_STEPS`，`14:` 条目存在；fresh DDL `resolutionNote TEXT NOT NULL DEFAULT ''` 与列步声明（TEXT/notNull/`"''"`）经 `columnDefinitionSql`（migrate-v7-to-v8.ts:32-41）逐字一致；`LEDGER_TABLE_COLUMNS` 13 列与 `ROW_COLUMNS` 对齐；v13→v14 复用同一 `V14_TABLE_DDL`，已带列文件在 `addMissingColumns` 探针（open-ledger.ts:310-324）下 no-op，测试 3 钉住；迁移失败后的重验路径未动。
2. **store 语义**：`dismissSuggestion` 先 trim 再判长、长度判定在 `runSerializedWrite` 触库之前，拒写行不动（含 `updatedAt`）；UPDATE 同写 status/resolvedAt/updatedAt/resolutionNote，`WHERE id AND projectId AND status='open'` 不越权；`listDismissedSuggestions` 只出 dismissed、`resolvedAt DESC, id DESC`、LIMIT 参数化；INSERT 13 列 / 9 占位 / 9 实参对位正确（id=NULL、resolutionNote=''）；30 天窗、每轮 3 条、唯一索引、SECRET_LIKE 零改动，且新测试回归钉住（第 30 天挡、31 天放行）。
3. **IPC/preload 契约**：长度只裁一次——steward-look.ts 全文无 500 判断；note 非 string → `steward_invalid_input`、`note-too-long` → `steward_invalid_input`、`not-open` → `steward_suggestion_not_found`（steward-ipc-support.ts:13 / steward-look.ts:37），两侧映射各有独立用例、互换即双红；跨项目「每项目取 10 → 归并 → slice(0,10)」边界成立（全局前十的行必在其项目前十内），合并用例钉住 cap=10 与降序；`toSuggestionView` 11 字段与 exact-keys 钉一致；远端面未动——`src/main/steward/remote` 无 suggestion 字样、`src/cli/handlers/steward-suggest.ts` 本 diff 零改动，§6.2 成立；preload api/bridge 与新类型一致，各 harness mock 已补 `listDismissedSuggestions`。
4. **测试有效性**（除 P2-1 所列）：v15 fixture 为真 v14 形态（openLedger fresh 后 DROP COLUMN + 降 stamp，非盖章法）；「截断当落库」会让 "refuses an over-long note" 的 `toEqual({dismissed:false,reason:'note-too-long'})` 与 `[before]` 深等双红；「映射互换」双红；「note 未 trim 入库」被 `'  already shipped upstream  '` 用例红。
5. **仓库红线**：store-suggestions.ts 约 279 代码行、steward-look.ts 约 172（限额 300，去空行/注释粗核，`.oxlintrc.json:186`；测试限额 800，320/265）；diff 新增行无 lint suppression、无 `@ts-ignore`、无新增 max-lines 绕过（ratchet baseline 未动）；无 `as` 型断言与非空断言（仅既有 `as const` 模式）；无 emoji（注释中的 `→` 是仓库既有判别注释风格，基线 store-suggestions.test.ts 已 3 处）；11 个 locale 新增键集合一致。

## 未核项

- 各断言的实际运行红绿未验证（任务明令禁跑测试）；P1/P2 的红绿结论来自静态推理（注册路径、断言语义），证据链在上方给出。
- 渲染层（steward-suggestions-pane.tsx 交互/分组）不归本面，未评审。

R1: needs fixes（P0=0 P1=1 P2=1 P3=1）

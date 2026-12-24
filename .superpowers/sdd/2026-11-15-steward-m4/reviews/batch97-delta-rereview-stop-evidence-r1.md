# 第九十七批 评审记录（R1：证据语义与判据读者）

- 首轮被评稿：`2047581061`（全量，13 文件 629 行新增，冻结检出 `/tmp/b97r-checkout`）→ 0 P0 / 0 P1 / 0 P2 / 4 P3。
- delta 复评被评稿：`ecd8d2ec4d`（7 文件 +149/−14，`2047581061` 的直接子提交，无 rebase）→ **0/0/0/1**。
- 收口确认被评稿：`f717c53f01`（5 文件 +41/−13）→ **0/0/0/0，完成**。

## 首轮 4 条 P3 与处置

1. §6 承诺的 `WatchdogSettleInput.facts` 文档句未兑现 → `store-run-writes.ts` 补文档（`ecd8d2ec4d`）。
2. `admissionOf` docstring 承诺「没答与答了空话可分」而代码折叠 → 按代码改措辞并钉用例。
3. `json_valid` 挡不住合法 JSON 的非对象载荷被 merge-patch 整体替换 → 加 `json_type = 'object'`，两条形状各一例。
4. 补写子查询按 `id DESC` 取行，与读者 `listEvents` 的 `at DESC, id DESC` 不同序 → 同序改造 + 反序用例。

## delta 轮（1 条 P3，新引入）

**截断按 UTF-16 码元硬切可在代理对中间下刀**（`router-stop-run.ts` 原 `reason.slice(0, 512-3)`）：宿主回执含增补平面字符
且界线落在该字符内时，账本行留下孤立代理，读回是残缺转义文本。触发苛刻、字段不参与判定，故 P3。
处置：改用仓内既有 `sliceAtCodeUnitLimit`（`src/shared/surrogate-safe-text-slice.ts`），新用例
`ends a cut sentence on a whole character, not half of one` 精确比字符串（非比长度），`f717c53f01`。

## 收口确认轮要点

- helper 语义与本处需求匹配（`limit` 为保留码元数、`length <= limit` 原样返回、末位高代理则退一格）；
  总界仍 ≤ 512，跨线时实收 511。
- 三条出口同一份证据文本、界只作用机器证据、`admissionOf` 折叠口径未变（本轮 `stop-and-settle.ts` 只改注释）。
- 新用例判别力：改回裸 `slice` 必红（孤立高代理使整串不等），界常量传错（512 而非 509）也红。
- **登记但不在本批处置**：`src/main/steward/router/router-session.ts:108,150` 对证据摘录按码元
  `slice(0, EVIDENCE_EXCERPT_CHARS)`，属同族旧缺陷（切的是 agent 输出、不在本批 diff 内）→ 另批顺手换成同一 helper。

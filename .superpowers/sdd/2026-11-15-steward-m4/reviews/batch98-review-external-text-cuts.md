# 第九十八批 评审记录（单路独立评审：外部文本切口）

- 被评稿：`91db7ea0c6`（基线 `15fadd4a59`，6 文件 +117/−6），冻结检出 `/tmp/b98r-checkout`（411 MB 全树），
  delta diff `/tmp/b98r.diff`（236 行）。被改文件与提交 blob 逐文件 `git hash-object` 核对一致。
- **路数与理由**：单路。理由——缺陷家族在第九十七批已被两路评审定过级（P3）、修法是把三处硬切换成仓内既有 helper、
  每处配一条自证夹具用例、宿主变异三处各精确击杀；无新增契约、无新增判据读取点。按 §13「门槛不变、路数按风险」，
  这里取单路 + 逐条自测，并把选择写在此处而不是留白。
- 结果：**0 P0 / 0 P1 / 0 P2 / 2 P3**，两条均不阻塞收口且都已处置（见下）。

## 评审逐项核到的（不是复述作者）

- `sliceAtCodeUnitLimit` 语义：`length <= limit` 原样返回，否则仅当 `charCodeAt(limit-1)` 为高位代理退一刀；
  三处调用都在超长分支，故「恰好 N 不截」原语义未动，截断后总长 ≤ 旧值，**不存在变长路径**。
- 用例夹具位置独立复算：`JSON.stringify` 前缀 `{"summary":"` 恰 12 码元、`x×3987` 落在 12..3998、
  astral 高/低代理正落在 3999/4000，与测试自带的 `charCodeAt` 断言吻合；IM 侧 astral 在 79/80。
- `summaryOf` 不截的理由有仓内同型先例：`store-suggestions.ts:225`「truncating would put words in the person's
  mouth（§4.10）」→ 超 500 回 `note-too-long` 且行保持 open。故「拒收而非截短」是既有裁决的外推，不是推脱。
- 牵连面为零：`dedupeKey` 不含引文文本；`fenced()` 只做词替换与代理对无关；`MAX_OUTPUT_BYTES` 限模型输出非 prompt 预算。
- 第四处：steward 内再无「外部文本 + 长度帽」的切口；余下命中属定位符剥离、定长 ASCII 码或数组取窗。
  另指出 `acceptancePrompt` 的命令行与 `draftPlanPrompt` 的 request 是**不截**（不截不产生半字符），属同族但不同题。

## 两条 P3 与处置

1. **F-1（测试判别力）**：`excerpt` 用例里真正杀裸切口的是 `encodeURIComponent` 探针，`not.toContain(astral)`
   对「半个字符」恒过——后人简化用例时删掉探针行，防线会静默消失而用例名还叫 surrogate 防线。
   处置：断言改为直接比码元片段——`toContain(json.slice(0, 3999))` 与 `not.toContain(json.slice(0, 4000))`，
   两条各杀一种错法（整对留下但切点越界 / 切出半个代理），并在注释里写明哪条杀什么。
2. **F-2（owner 项缺上下文）**：`summaryOf` 的登记项没写回执去向、没引 §4.10 既有先例、也没说明「IM 平台自身
   对单条消息另有上限（具体数值本批未核）」。处置：spec D-M5-13 段补三行，并把「拍板时要一并定的三件事」列明
   （上界取值须不松于平台上限、回执回原会话还是只落卡、拒收时 trigger 行落什么态）。

## 未核（评审者自己列的）

- 冻结检出的来历（纯树无 `.git`，只能核内容不能核提交号）——下一轮改进：随包给一份 `REVISION` 文件写明提交号。
- 宿主 1486 例/型检/ratchets 未复跑（按 brief 约定不复跑）。
- 各 IM 平台单条消息长度上限的具体数值（外部文档，超出冻结稿取证面）。

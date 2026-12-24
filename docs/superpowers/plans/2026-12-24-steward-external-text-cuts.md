# 外部文本切口落在字符边界（D-M5-13）实现计划

状态（2026-12-24）：已执行完毕——提交 `91db7ea0c6`，红→绿与三处变异在宿主验过，独立评审与台账见 `.superpowers/sdd/2026-11-15-steward-m4/progress.md` 第九十八批。本批缺陷来自第九十七批 delta 复评的登记项，故计划与执行同期落笔；复选框按仓库惯例不逐条回勾。

**Goal:** 把 Steward 里「按 UTF-16 码元硬切外部文本再入账/入提示词」的三处切口，统一换成仓里既有的 surrogate-safe 切口，使账本与 judge 提示词里不再出现半个字符。

**Architecture:** 不新增机制——复用 `src/shared/surrogate-safe-text-slice.ts` 的 `sliceAtCodeUnitLimit`（ai-vault、handoff、会话命名等 10+ 生产模块已用它防同一件事），只把三处 `slice(0, N)` 换成它，并给 IM 卡面引文的字面量长度起名 `BLOCKED_QUOTE_UNITS`。每处配一条**自证夹具**的用例：先断言那个增补字符正好压在界线上，再断言结果里没有半个它——否则用例会在一个从未触发的分支上空转。

**Spec:** `docs/superpowers/specs/2026-12-08-steward-m5-look-around-design.md`（§4.9 D-M5-13 段、§5 A-M5-13、§6 改动面；批次九十七已把同一条界写进 D-M5-12）

**台账：** 沿用程序级台账 `.superpowers/sdd/2026-11-15-steward-m4/progress.md`，本批记为**第九十八批**。

## Global Constraints

- 新代码禁用 `as` 与非空断言；不新增 lint 抑制。
- 不写文案测试；`max-lines` 300（`.ts`，skipBlankLines+skipComments）/ 400（`.tsx`）/ 800（测试）。
- vitest 单 worker；测试与型检只在宿主上跑（本机不跑重活），指定宿主不可用则如实记「未跑」。
- 提交信息中文正文 + `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`；`docs` 与 `.superpowers` 被 gitignore，需 `git add -f`。
- 代码、注释、日志、文档里不用 emoji：测试夹具用码点转义 `'\u{1F600}'` 表示增补平面字符。
- 人写的文字不许静默截断（§4.10）：本批只动「机器证据 / 外部回执」类的切口。

## Task 1: 三处切口与三条自证用例

**Files:**

- Modify: `src/main/steward/router/router-session.ts`（`criterionLine`、`excerpt`，各加/改文档说明切口口径）
- Modify: `src/main/steward/triggers/im/im-deliver.ts`（`BLOCKED_QUOTE_UNITS = 80` 提常量、`reportBlocked` 换切口）
- Test: `src/main/steward/router/router-session.test.ts`（两条）
- Test: `src/main/steward/triggers/im/im-deliver.test.ts`（一条）

- [x] **Step 1: 先写红的用例**（三处各一条，夹具自证界线正落在代理对内）
- [x] **Step 2: 跑红**（宿主）——`3 failed | 42 passed`，三条正是新用例；`excerpt` 那条报 `URIError: String contained an illegal UTF-16 sequence`，另两条 diff 里可见多出的孤立代理
- [x] **Step 3: 实现**——三处 `slice(0, N)` 改 `sliceAtCodeUnitLimit(x, N)`；注意 `triggers/im/` 到 `src/shared` 是四层相对路径
- [x] **Step 4: 跑绿**（宿主）——`45 passed (45)`
- [x] **Step 5: 回归与门禁**（宿主）：`src/main/steward` 全量、`bun check src/main/steward`、oxlint、`check:ratchets`、changed-quality
- [x] **Step 6: 变异**——三处各退回裸 `slice`，逐条点名期望变红的用例（M98-a/b/c）
- [x] **Step 7: 提交并推送、测试机部署固化**

## Review Focus

评审最可能挑、而单测不一定覆盖的：

1. **界值语义有没有被改动**：`sliceAtCodeUnitLimit` 在 `value.length <= limit` 时原样返回，故「恰好 N 个码元不截」的既有行为必须保持；截断标记（`…(truncated)` / `\n…(truncated)`）与总长度上界（N + 标记）不得变大。
2. **提示词预算**：验收 prompt 的截断点若因整字符退出而少一个码元，是否影响任何按长度算的预算（`maxOutputBytes`、卡片渲染）。
3. **还有没有第四处**：steward 之外不管，steward 之内凡把外部文本截断入账/入提示词的地方都要列出来，别只修被点名的三处。
4. **不该截的地方别截**：`summaryOf` 进 `steward_triggers.summary` 并最终成为派发给 worker 的任务描述——那是人写的话；本批给它加界属行为错误，登记为 owner 决定（超限应显式拒收并回执，而非静默截短）。
5. **夹具是否真能变红**：三条用例是否都自证「字符正好压在界线上」；不自证的用例在另一条实现路径上会静默通过。

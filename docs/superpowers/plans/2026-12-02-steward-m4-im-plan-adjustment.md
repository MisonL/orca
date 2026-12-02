# Steward M4 IM 开发方案调整（增量计划）

> **For agentic workers:** 这是 `2026-11-15-steward-m4-events-and-self-healing.md` 的增量计划，只覆盖 Task 7 的 IM 部分。执行前先读设计稿 §5.3、§14 与主计划 Task 7；本文件与设计稿冲突时以设计稿为准，并先改设计稿再改计划。

**Goal:** 在不暴露公网回调的前提下，交付飞书、企微、钉钉三家交互式机器人的入站与写回；Slack 按 Socket Mode 保留，但以官方文档复核为开工前置。三家优先走长连接，企微 API 回调默认不做、仅在租户明确要求时后置实现。

**Architecture:** 五段管线：transport → normalize → deliver（准入）→ ledger → router。适配器只负责平台协议与字段归一化；`deliver` 负责项目映射、白名单、频率闸门、`admitEvent`、`recordTrigger` 与 `submit`。平台在收到成功应答后即可重投，因此**账本写入必须早于成功应答**；草拟与派发异步执行。写回只允许「人答卡」与「schedule」两个入口，worker 永远不触发。

**Tech Stack:** TypeScript · Electron 主进程 · 既有 `ws@8` · 平台 SDK（Phase 0 定版）· vitest（单 worker）

**Spec:** `docs/superpowers/specs/2026-11-15-steward-m4-events-and-self-healing-design.md`（§5.3/§14，2026-12-02 已按 Codex 评审收口）

---

## 0. 现状与与旧计划的差异

**现状（2026-12-02 工作树取证）：**

- GitHub 适配器已完成（第 48 批）：`github-adapter.ts`、`github-adapter-deliver.ts`、`github-adapter-parse.ts`。
- IM **零代码**：`triggers/im/` 不存在；`ImOrigin`、`imOriginKey`、`imExternalId` 已存在（`origin-keys.ts`）；`ImMessageInput.from` 仍是单个 `string`（`trigger-model.ts:92`）。
- `RouterTrigger.source` 已含 `'im'`（`shared/steward-m3-types.ts:125`）。
- `stewardIm` 设置、凭证文件、四种 SDK 均不存在；`package.json` 只有 `ws@8`。
- 准入闸门六项全开（`build-capabilities.ts`），IM 事件不会被 `prerequisite-missing` 挡住。

**旧计划必须改掉的口径：**

| 旧口径                                                      | 新口径                                                                      |
| ----------------------------------------------------------- | --------------------------------------------------------------------------- |
| 企微是 `SendOnlyImAdapter`                                  | 企微走智能机器人入站；长连接优先，回调可选                                  |
| `ImEvent = { source, externalId, projectHint, text, from }` | 增加 `originKey`、`ImPrincipal`、`ImChat`、`ImReplyTarget`                  |
| 去重键末段用 messageTs                                      | 用平台官方排重键：飞书 `message_id`、企微 `msgid`、钉钉 `msgId`、Slack `ts` |
| 白名单只存账号                                              | 五元组 `(source, tenant, appId, principal.kind, principal.value)`           |
| 写回失败静默                                                | 无可持续通道时 `skipped: no-writeback-channel` 可见                         |
| 企微回调 GET/POST 契约已核实                                | 只有 GET 1 秒与 `ReceiveId` 空串已核实；POST 时限/重试次数未核实            |

---

## 1. 范围

**做：**

- 四家适配器（飞书、Slack、企微、钉钉）的入站长连接与文本消息归一化。
- 三家（飞书、企微、钉钉）的写回；Slack 的 `chat.postMessage` 写回。
- 项目映射、五元组白名单、每 chat 频率闸门、官方排重键、准入闸门、跳过卡片。
- 凭证文件 0600、配置解析、连接生命周期、断线重连与单连接约束。
- 单元测试 + 假 transport 集成测试；真实租户冒烟清单（启用前必须执行）。

**不做（本计划边界）：**

- IM 内审批/派发（设计 §5.3 已禁止）；只回「请回到 Orca 处理」。
- 图片/语音/文件/视频的内容理解；v1 只消费文本，其他类型记 `skipped: unsupported-content`。
- 群管理、卡片交互、流式消息、模板卡片编辑。
- 企微 API 回调默认不实现；需要公网回调的租户单独走 7G。
- Slack 官方文档本轮未重核，开工前必须先复核（7D Step 0）。
- 真实租户验收不在编码阶段执行；但每个平台「启用」前必须完成冒烟（7H）。

---

## 2. 配置、身份与凭证

### 2.1 设置形状（`src/shared/steward-settings-types.ts`）

```ts
export type StewardImSettings = {
  /** 总开关；只有 true 才启动任何 IM 连接。 */
  enabled?: boolean
  connections?: StewardImConnection[]
}

export type StewardImConnection = {
  /** 本机唯一，用于日志与凭证引用，不参与平台身份。 */
  id: string
  source: 'feishu' | 'slack' | 'wecom' | 'dingtalk'
  transport:
    | 'feishu-long-connection'
    | 'slack-socket-mode'
    | 'wecom-long-connection'
    | 'wecom-callback'
    | 'dingtalk-stream'
  /** 平台租户：飞书 tenant_key、Slack team id、企微/钉钉配置的 corpId。 */
  tenant: string
  /** 平台应用/机器人 id：飞书 app_id、Slack bot user id、企微 BotID、钉钉 chatbotUserId。
   * 钉钉的 Stream 认证不走 appId，用凭证里的 clientId（AppKey）。 */
  appId: string
  /** 指向 im-credentials.json 里的一条凭证；设置文件不存 secret。 */
  credentialRef: string
  projects: StewardImProjectBinding[]
}

export type StewardImProjectBinding = {
  projectId: string
  /** 精确匹配的平台会话 id，空数组表示该连接不接收任何会话。飞书 `chat_id`（`oc-…`）、
   * Slack channel/会话（`C…`，单聊 `D…`）、钉钉 `conversationId`、企微 `chatid`
   * （单聊用对方 `userid`）。只有企微的单聊键是用户 id。 */
  chats: string[]
  /** 允许驱动管家的平台账号，按 kind + value 精确匹配。 */
  allowFrom: { kind: ImPrincipalKind; value: string }[]
}
```

规则：

- `enabled !== true` 时不建连接；单个 connection 配置不完整时返回 `SendOnlyImAdapter` 并写一条 `im-config:<connectionId>` 卡（每连接一次）。
- 同一 `(source, tenant, appId)` 只允许一条连接；重复配置按第一个生效，并写配置卡。
- `chats` 不配通配符；没有显式会话就不接收，避免「拉进群就自动可驱动」。
- `credentialRef` 找不到凭证时连接不启动，写 `im-credential:<connectionId>` 卡。

### 2.2 凭证（`userData/steward/im-credentials.json`，0600）

```ts
type ImCredentialFile = {
  version: 1
  entries: Record<
    string,
    {
      source: 'feishu' | 'slack' | 'wecom' | 'dingtalk'
      /** 飞书 app secret。 */
      appSecret?: string
      /** Slack bot token（xoxb-）与 Socket Mode app token（xapp-）。 */
      botToken?: string
      appToken?: string
      /** 企微智能机器人 Secret。 */
      botSecret?: string
      /** 钉钉企业自建应用 ClientID（AppKey）。 */
      clientId?: string
      /** 钉钉 ClientSecret（AppSecret）。 */
      clientSecret?: string
    }
  >
}
```

- 读取时检查文件模式；不是 0600 时拒绝加载并在接班会写一条可见卡片（不自动改权限）。
- 凭证只进适配器，不进日志、不进账本、不进 RPC DTO。
- 同 UID 可读的风险沿用 §5.1 B5 的既有声明，不新增缓解承诺。

### 2.3 身份映射（固定表）

| 平台  | tenant              | appId                           | chat                            | principal                                                                                |
| ----- | ------------------- | ------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------- |
| 飞书  | `header.tenant_key` | `header.app_id`                 | `message.chat_id`               | `open_id`（`kind: feishu-open-id`）                                                      |
| 企微  | 连接配置的 corpId   | `aibotid`，必须等于配置的 BotID | 群 `chatid`；单聊 `from.userid` | `from.userid`（`wecom-userid`，可能是加密值）                                            |
| 钉钉  | 连接配置的 corpId   | `chatbotUserId`，必须等于配置值 | `conversationId`                | 发布后 `senderStaffId`（`dingtalk-staff-id`）；发布前 `senderId`（`dingtalk-sender-id`） |
| Slack | `team_id`           | 配置的 bot user id              | `channel`                       | `user`（`slack-user-id`）                                                                |

- 缺任一段：记 `externalId = originKey = local:<uuid>` 的 `skipped: identity-missing` 诊断行，不派发；身份齐全但非文本记 `skipped: unsupported-content`。
- `originKey` 的 `thread`：飞书 `thread_id`、Slack `thread_ts`；企微/钉钉无 thread 时用 `Asia/Shanghai` 当天日桶，时区写死。日桶取平台消息发生时间 `messageAt`，不取本地 `receivedAt`（跨午夜重投必须同键）。
- `externalId` 末段：飞书 `message_id`、企微 `msgid`、钉钉 `msgId`、Slack `ts`。

---

## 3. 类型与接口（`src/main/steward/triggers/im/im-types.ts`）

```ts
export type ImSource = 'feishu' | 'slack' | 'wecom' | 'dingtalk'

export type ImPrincipalKind =
  | 'feishu-open-id'
  | 'wecom-userid'
  | 'dingtalk-staff-id'
  | 'dingtalk-sender-id'
  | 'slack-user-id'

export type ImPrincipal = { kind: ImPrincipalKind; value: string }

export type ImChat = {
  tenant: string
  appId: string
  source: ImSource
  chatId: string
  threadId?: string
}

export type ImReplyTarget =
  | { kind: 'chat'; chat: ImChat }
  | { kind: 'callback'; url: string; expiresAt: number; reusable: boolean }
  | { kind: 'none' }

export type ImEvent = {
  source: ImSource
  externalId: string
  originKey: string
  projectHint: string | null
  text: string
  from: ImPrincipal
  chat: ImChat
  reply: ImReplyTarget
  /** 平台消息发生时间；日桶与跨午夜重投的稳定性靠它。 */
  messageAt: number
  /** 本进程接收时间；账本时钟与限流用它。 */
  receivedAt: number
}

export type ImRejection = {
  kind: 'rejected'
  reason: 'identity-missing' | 'unsupported-content'
  source: ImSource
  messageId: string | null
  text: string
  from: ImPrincipal | null
  chat: ImChat
  messageAt: number
  receivedAt: number
}

export type ImAck = 'accepted' | 'duplicate' | 'blocked'

export type ImIngressHandlers = {
  /** 必须在平台成功应答前 resolve；重复事件也要快速 resolve。 */
  onEvent: (event: ImEvent) => Promise<ImAck>
  /** 缺身份/非文本也先落诊断行再应答，适配器不得静默丢弃。 */
  onRejected: (rejection: ImRejection) => Promise<ImAck>
}

export type ImAdapterHandle = { stop(): Promise<void> }

export type ReceivingImAdapter = {
  canReceive: true
  start(handlers: ImIngressHandlers): Promise<ImAdapterHandle>
  send(target: ImReplyTarget, text: string): Promise<void>
}

export type SendOnlyImAdapter = {
  canReceive: false
  send(target: ImReplyTarget, text: string): Promise<void>
}

export type ImAdapter = ReceivingImAdapter | SendOnlyImAdapter
```

- 平台 SDK 类型不得泄漏到 `im-types.ts` 之外；适配器内部可以自由使用。
- `trigger-model.ts` 的 `ImMessageInput` 由本类型取代；保留 `ImOrigin` 作为 `im-types` 的底层键，不重复定义。
- `SkipReason` 增加：`identity-missing`、`no-writeback-channel`、`unsupported-content`；同步所有穷举/文案映射。

---

## 4. 入站管线（`im-deliver.ts`）

`deliverImEvent(input, adapterEvent)` 的固定顺序，任何一步失败都不派发：

1. **归一化**：适配器产出 `ImEvent` 或 `ImRejection`（`makeImIngressEvent`）；`deliver` 不再信任平台原始 JSON。
2. **排重快路径**：按 `externalId` 查触发器；已存在且非 `delivery-pending` → `duplicate`；仍是 `delivery-pending` → 重试派发（见 8），不重复落账。
3. **连接解析**：按 `(source, tenant, appId)` 找 connection；找不到 → `project-unknown`。
4. **项目映射**：在该 connection 的 `projects` 里按 `chat.chatId` 精确匹配；没有 → `project-unknown`。
5. **白名单**：`allowFrom` 五元组精确匹配；不匹配 → `not-authorized`。
6. **频率闸门**：内存滑动分钟，key=`tenant|appId|source|chatId`；超过 5 条/分钟 → `rate-limited`。
7. **准入**：`admitEvent({ projectKnown, senderAllowed, chatEventsThisMinute, available, inFlightTaskId: null })`。
8. **落账**：admitted → 先写 `state: delivery-pending`；跳过态直接写 `skipped`。`recorded === false` → `duplicate`。
9. **派发**：调用 `submit({ kind: 'external', source: 'im', ... })` 后**立即**向平台回 `accepted`（飞书只给 3 秒，不能等草拟）；`submit` resolve 后 `markTriggerDelivered(externalId)` 把行改成 `accepted`，抛错（如 database is locked）则**行保持 pending**，由启动恢复与下一次重投重试。pending 行本身就是持久交接点，同一稳定 `externalId` 再次提交由 router 排重。
10. **跳过卡片**：非 accepted 且有项目时，`appendProjectEventOnce`，dedupeKey=`im-blocked:<projectId>:<reason>`；`identity-missing` 没有 projectId 时只写触发器表（`local:<uuid>` 键）。
11. **诊断路径**：`deliverImRejection` 处理缺身份（`local:<uuid>`）与身份齐全的非文本（平台键，`unsupported-content`），同样先落账再应答。
12. **启动恢复**：`recoverPendingImDeliveries({ store, submit })` 在 router 启动时重投所有 `delivery-pending`，成功后 mark；失败留待下次。
13. **应答**：以上全部完成后才向 transport resolve；草拟/派发不阻塞应答。

约束：

- `recordTrigger` 是同步 SQLite 写；如果单次写入超过 3 秒预算的 1/3，记一条可见告警（说明 ack 风险），不改变顺序。
- 频率闸门不持久化；进程重启清零可接受（重启本身已打断连接）。
- 同一 chat 的限流键必须与 `ImChat` 同源，不允许适配器另算一套。

---

## 5. 分阶段任务

### 7A 类型、设置、凭证（0.5–1 天）

**Files:**

- Create `src/main/steward/triggers/im/im-types.ts`
- Create `src/main/steward/triggers/im/im-credentials.ts`
- Modify `src/shared/steward-settings-types.ts`
- Modify `src/main/steward/triggers/trigger-model.ts`
- Test `src/main/steward/triggers/im/im-credentials.test.ts`、`im-types.test.ts`

**步骤：**

1. 写失败测试：缺凭证 → 拒绝加载；权限非 0600 → 拒绝；五元组不匹配 → `not-authorized`；`identity-missing` 不生成键。
2. 实现类型与 `loadImCredentials(path)`（只读、不落日志、错误只带 connectionId）。
3. 扩展 `SkipReason` 与所有穷举/文案映射。
4. `pnpm vitest run --config config/vitest.config.ts src/main/steward/triggers/im` 绿。

**验收/变异：**

- 删掉 `identity-missing` 分支 → 缺 tenant 的用例应红。
- 把权限检查改成只 warning → 非 0600 用例应红。

### 7B 入站管线与频率闸门（1–1.5 天）

**Files:**

- Create `src/main/steward/triggers/im/im-deliver.ts`
- Create `src/main/steward/triggers/im/im-rate-gate.ts`
- Create `src/main/steward/triggers/im/im-ingress.ts`
- Test `im-deliver.test.ts`、`im-rate-gate.test.ts`、`im-ingress.test.ts`

**步骤：**

1. 先写假适配器：`FakeImAdapter` 可注入事件、记录 ack 顺序。
2. 写测试：非白名单只入表；重复 `externalId` 返回 duplicate 且不 submit；第 6 条/分钟 rate-limited；缺 prerequisite 不派发；project 未配置不派发；ack 发生在 `recordTrigger` 之后。
3. 实现 `deliverImEvent` 与 `ImChatRateGate`（滑动 60 秒，teardown 清空）。
4. 实现 `ImIngress`：按 connection 创建适配器、启动/停止、重连退避、同一 `(source, tenant, appId)` 只允许一个活动连接。
5. 单 worker 测试绿。

**验收/变异：**

- 把 `recordTrigger` 移到 ack 之后 → 「ack 顺序」用例红。
- 把频率闸门 key 改成只按 source → 两个 chat 互相限流的用例红。
- 去掉 duplicate 分支 → 重投用例红。

### 7C 飞书适配器（1–1.5 天）

**状态（2026-12-02）**：适配器与 SDK gateway 已实现，60 例 IM 测试与 4 条变异通过；真实租户冒烟和打包后 WSClient 验证未做（7H）。

**Files:**

- Create `src/main/steward/triggers/im/feishu-adapter.ts`
- Test `feishu-adapter.test.ts`
- Phase 0 定版 `@larksuiteoapi/node-sdk`（当前 registry 1.77.0），写入 `package.json` 并锁版本

**步骤：**

1. **Phase 0**：确认 SDK 在 Electron 主进程/打包后的 WSClient 可用；确认 `im.message.receive_v1` 事件结构与 §5.3 字段一致。
2. 假 transport 测试：文本事件 → `ImEvent`（tenant_key/app_id/open_id/chat_id/message_id）；重复 `message_id` → duplicate；非文本 → `unsupported-content`；缺 `chat_id` → identity-missing。
3. 实现 `start()`：WSClient 建连；handler 调 `onEvent`，resolve 后才返回；异常转成可重试错误，不吞。
4. 实现 `send()`：`POST /open-apis/im/v1/messages?receive_id_type=chat_id`，scope `im:message:send_as_bot`；230020 退避并记可见失败。
5. 限频：同一用户 5 QPS、同群共享 5 QPS、接口级 1000 次/分钟与 50 次/秒；服务端限流不重试到超限。
6. 单 worker 测试绿。

**验收/变异：**

- 把 ack 移到 `onEvent` 之前 → 崩溃恢复用例红。
- 把去重键换成 `event_id` → 重投用例红。
- 删掉 230020 退避 → 限流用例红。

**真实租户冒烟（7H 执行）**：管理员完成应用发布/审核；机器人进群；关掉公网只留出站；@ 一条、DM 一条；断线重连只入表一次；写回一条。

### 7D Slack 适配器（0.5–1 天）

**状态（2026-12-02）**：适配器与 SDK gateway 已实现，74 例 IM 测试与 4 条变异通过；真实 workspace 冒烟和打包后 Socket Mode 验证未做（7H）。

**Files:**

- Create `src/main/steward/triggers/im/slack-adapter.ts`
- Test `slack-adapter.test.ts`
- Phase 0 定版 `@slack/socket-mode`（3.2.0）+ `@slack/web-api`

**步骤：**

1. **Step 0（已完成，2026-12-02）**：Socket Mode 用 app-level `xapp-` token + `apps.connections.open`，无公网 Request URL；频道 @ 订阅 `app_mention`（`app_mentions:read`），单聊订阅 `message.im`（`im:history`）；`thread_ts` 可选，缺失按当天日桶；忽略 `bot_id`/`bot_message` 与编辑/删除子类型；发送 `chat.postMessage`（`chat:write`，约 1 条/秒/频道）。结论已写入设计 §5.3/§14 与台账。
2. 假 transport 测试：`app_mention` → `ImEvent`（team/user/channel/ts）；重复 `ts` → duplicate；子类型（编辑/删除）忽略。
3. 实现 `start()`/`send()`；Socket Mode 重连退避；`chat.postMessage` 的 rate limit 退避。
4. 测试绿。

**验收/变异：**

- 删掉 `bot_id` 过滤 → 机器人自回环用例红。
- 把 `thread_ts` 丢失 → originKey 分组用例红。

### 7E 企微长连接（1–1.5 天）

**状态（2026-12-02）**：适配器与 SDK gateway 已实现，84 例 IM 测试与 3 条变异通过；真实企业微信租户、24h/30/1000 写回限额与打包后 SDK 验证未做（7H）。

**Files:**

- Create `src/main/steward/triggers/im/wecom-adapter.ts`
- Test `wecom-adapter.test.ts`
- Phase 0 定版 `@wecom/aibot-node-sdk`（当前 registry 1.0.7；发布者 WecomTeam，需核实许可证与协议版本）或按 101463 用 `ws` 实现并单独评审

**步骤：**

1. **Phase 0**：确认 SDK 支持 `aibot_subscribe`、`aibot_msg_callback`、`aibot_respond_msg`、`aibot_send_msg`；确认同一机器人只能一条连接（新连接踢旧连接）。
2. 假 transport 测试：群 @ 文本 → `ImEvent`（aibotid/msgid/chatid/chattype/from.userid）；单聊 → chat=userid；`aibotid` 与配置不符 → identity-missing；非文本 → unsupported-content。
3. 实现 `start()`：BotID+Secret 订阅；handler 完成 `onEvent` 后再回复/ack；断线退避；被踢后不自动重连抢线（记录并等待下一次退避）。
4. 写回：
   - `chat` 目标：`aibot_send_msg`；维护每会话「用户是否发过消息」与 24 小时回复窗口；30 条/分钟、1000 条/小时。
   - `callback` 目标：`response_url` 一次性、1 小时；过期不重试。
   - schedule 无可用 `chat` 目标 → `skipped: no-writeback-channel`。
5. 测试绿。

**验收/变异：**

- 删掉「用户先发过消息」检查 → schedule 用例红。
- 把 response_url 当可重复使用 → 第二次发送用例红。
- 删掉 30/1000 限速 → 限流用例红。

### 7F 钉钉 Stream（0.5–1 天）

**状态（2026-12-02）**：适配器与 SDK gateway 已实现，94 例 IM 测试与 3 条变异通过；真实钉钉 Stream、发布前后身份、打包后 SDK 与 robot API 写回未做（7H）。

**Files:**

- Create `src/main/steward/triggers/im/dingtalk-adapter.ts`
- Test `dingtalk-adapter.test.ts`
- Phase 0 定版 `dingtalk-stream`（当前 registry 2.1.6-beta.1，beta 风险；不可接受则按 Stream 协议用 `ws` 实现并单独评审）

**步骤：**

1. **Phase 0**：确认 SDK 支持 topic `/v1.0/im/bot/messages/get`、ACK、重连；确认 beta 版本的升级策略。
2. 假 transport 测试：群 @ → `ImEvent`（msgId/conversationId/conversationType/chatbotUserId/senderStaffId 或 senderId）；单聊 → chat=conversationId；缺 robot id → identity-missing。
3. 实现 `start()`：凭证里的 `clientId`（AppKey）/`clientSecret`（AppSecret）建 Stream；`appId`（chatbotUserId）只用于机器人事件身份，不参与认证；handler 完成 `onEvent` 后 ACK；重复 `msgId` 快速 ACK。
4. 写回：`sessionWebhook` 作为 `callback` 目标（带过期）；过期改用机器人 API；`senderStaffId` 发布后才用于白名单。
5. 测试绿。

**验收/变异：**

- 把 staffId 与 senderId 当同一 kind → 白名单用例红。
- 用 chatbotUserId 当 ClientID → 认证字段用例红。
- 删掉 sessionWebhook 过期判断 → 过期发送用例红。

### 7G 企微 API 回调（可选，1 天，默认关闭）

**触发条件：** 目标租户明确不能使用长连接，且用户书面同意暴露回调端点。

**Files:**

- Create `src/main/steward/triggers/im/wecom-callback.ts`
- Test `wecom-callback.test.ts`

**步骤：**

1. GET：URL decode、验签、AES 解密、1 秒内原样回显明文 `echostr`（已核实）；`ReceiveId` 传空字符串。
2. POST：验签、解密、`aibotid` 校验，然后等 `onEvent` 持久化完成再回成功应答；草拟与派发异步，重复 `msgid` 快速 ACK；未授权/超频不派发；正文不落日志。
3. GET 的 1 秒时限已核实；智能机器人 POST 的时限与重试次数未核实。实现不依赖重试次数，也不先回 200 再处理：成功应答只表示「已安全落账」。台账登记待真实租户确认。
4. 安全测试：错误签名、错误密钥、畸形密文、跨机器人 `aibotid` 全部拒绝。

**验收/变异：**

- 跳过验签 → 安全用例红。
- 用 corpId 作为 `ReceiveId` → 解密用例红。

### 7H 写回接入与灰度（0.5–1 天）

**状态（2026-12-03）**：写回主链路已实现——v12 `steward_im_replies` sidecar、`im-writeback.ts` 两个入口（人答卡/ schedule）、`im-runtime.ts` + `im-boot.ts`、orcad 与桌面宿主接线、人答卡 hook 与 schedule notifyFired；84 文件 980 例全绿，5 条变异通过。钉钉 sessionWebhook 过期后的机器人 API 写回已于 12-03 补上（`dingtalk-robot.ts`，端点未在真实租户验证）。企微写回已加本机 30/分钟、1000/小时/会话闸门（12-03，平台侧未实测）。未做：真实租户冒烟、打包后 SDK 验证、企微 API 回调（仍后置）、灰度开关的真实租户验证。

**Files:**

- Modify `src/main/steward/router/runner-human.ts`（人答卡后的写回入口，按现有写回路径接线）
- Modify `src/main/steward/triggers/schedule-adapter.ts`（schedule 启动通知的写回目标）
- Create `src/main/steward/triggers/im/im-writeback.ts`
- Create `src/main/steward/ledger/store-im-replies.ts`（`externalId → ImReplyTarget` 的主进程索引）
- Test `im-writeback.test.ts`、`store-im-replies.test.ts`

**步骤：**

1. **回复目标落账**：`deliverImEvent` 在接受事件时把 `ImReplyTarget` 写入 `steward_im_replies`（主键 `externalId`，列 `projectId`、`targetJson`、`createdAt`、`expiresAt`、`consumedAt`）。`RouterTrigger` 不带 target：卡片只按 `externalId` 回链，人回答时由 `triggerId`/`externalId` 反查。`chat` 目标长期有效，随触发器保留期清理；`callback` 目标用平台给的过期时间，且只允许消费一次（`consumedAt` 非空后拒绝再次发送）。
2. **一次性与过期用例**：同一 callback 第二次写回被拒绝；过期 callback 被拒绝并记 `skipped: no-writeback-channel`；chat 目标重投不重复写回。
3. 写回只从两个入口调用：`human-action` 成功、`schedule` 到点；worker/草拟器无调用路径。
4. 按 `ImReplyTarget` 选择 `chat` / `callback`；`none`、已过期、已消费或前置不满足 → 记 `skipped: no-writeback-channel` 并在接班会可见。
5. 每个平台一个启用开关；未完成真实租户冒烟的平台保持关闭，连接可以只读/仅入表但不派发。
6. 增加 kill switch：关闭 connection 立即停止接收与写回，不影响已有任务。

**验收/变异：**

- 给 worker 加一条写回调用 → 设计约束测试红（grep/类型层禁止）。
- 关闭 enable 后仍派发 → 灰度用例红。

---

## 6. 验收矩阵

| 平台             | 单元/假 transport                                | 真实租户冒烟（启用前）         | 管理员前置        |
| ---------------- | ------------------------------------------------ | ------------------------------ | ----------------- |
| 飞书             | 事件映射、3 秒 ack、message_id 去重、230020 退避 | 到站、写回、重连去重、崩溃恢复 | 发布审核或免审    |
| Slack            | app_mention、ts 去重、bot 自回环过滤             | 到站、写回、重连去重           | 安装应用/授权     |
| 企微长连接       | msgid 去重、24h/30/1000、主动推送前置            | 到站、写回、schedule 跳过      | 成员可建（默认）  |
| 钉钉 Stream      | msgId 去重、staffId/senderId 区分                | 到站、写回、发布前后身份       | 开发者权限 + 发布 |
| 企微回调（可选） | 验签/AES/ReceiveId 空串/重放                     | 仅在实际启用时                 | 公网回调地址      |

**变异清单（每条验收必须能变红）：**

- 删掉「先落账后 ack」→ 崩溃恢复用例红。
- 日桶改用 `receivedAt` → 跨上海午夜的重投排重用例红。
- 落账直接写 `accepted` 而不是 `delivery-pending` → 锁失败/崩溃后的重投恢复用例红。
- `stopAll` 吞掉 handle 错误 → stop 汇总与重试用例红。
- 写回不落 `externalId → ImReplyTarget` 索引 → 人答卡回链用例红。
- 去重键换成 `event_id`/时间戳 → 重投用例红。
- `originKey` 去掉 appId/tenant → 跨租户/跨应用撞键用例红。
- staffId 与 senderId 互换 → 白名单用例红。
- 删掉 schedule 写回前置 → `no-writeback-channel` 用例红。
- 重复使用 `response_url` → 过期用例红。
- 跳过回调验签 → 安全用例红。

---

## 7. 排期与依赖

| 阶段 | 内容                         | 估时     | 依赖           |
| ---- | ---------------------------- | -------- | -------------- |
| 0    | SDK/打包/租户前置核实        | 0.5 天   | 无             |
| 7A   | 类型、设置、凭证             | 0.5–1 天 | 0              |
| 7B   | 入站管线、频率闸门、生命周期 | 1–1.5 天 | 7A             |
| 7C   | 飞书                         | 1–1.5 天 | 7B             |
| 7D   | Slack（先复核文档）          | 0.5–1 天 | 7B             |
| 7E   | 企微长连接                   | 1–1.5 天 | 7B             |
| 7F   | 钉钉 Stream                  | 0.5–1 天 | 7B             |
| 7G   | 企微回调（可选）             | 1 天     | 7E，且用户同意 |
| 7H   | 写回、灰度、冒烟             | 0.5–1 天 | 7C–7F          |

总计约 **7–9 个工作日**（不含真实租户等待时间）。7D/7E/7F 可在 7B 后并行，但同一时间只允许一个实现者改 `router-runtime-trigger-scans.ts` 与启动接线。

---

## 8. 风险与裁定

- **R-IM-1（长连接优先）**：v1 只做长连接，公网回调默认不做。代价：企微租户若只能回调，需单独立项 7G；收益：攻击面与部署成本归零。
- **R-IM-2（文本优先）**：v1 只消费文本；图片/语音/文件记 `unsupported-content`。代价：功能面窄；收益：不引入媒体下载/存储/解析的安全面。
- **R-IM-3（Slack 文档门）**：Slack 未重核官方文档前不写代码；复核不通过则暂停该适配器，不猜字段。
- **R-IM-4（真实租户门）**：编码可以先行，但每个平台未完成冒烟不得打开 `canReceive`/派发；冒烟清单见 §6。
- **R-IM-5（SDK 风险）**：钉钉 `dingtalk-stream` 当前为 beta、企微 SDK 需核实发布者与协议版本；不可接受时按官方协议用 `ws` 实现，但必须单独评审并补协议测试。
- **R-IM-6（3 秒预算）**：飞书 ack 前的 SQLite 写必须实测；超过预算 1/3 要记可见告警，不能靠「通常很快」。
- **R-IM-7（同 UID 凭证）**：沿用 B5，不新增「worker 读不到」的承诺。

---

## 9. 与主计划的关系

- 主计划 Task 7 的 GitHub 部分已完成（第 48 批），本文件只接管 IM 部分。
- 主计划 Task 7 的「企微是 `SendOnlyImAdapter`」与「已知不做 #5 企微只能写回」两处旧口径，随本文件同步改掉。
- 本文件不改变 Task 8–10 的顺序；IM 仍排在 GitHub 之后、失败升级聚合之前。

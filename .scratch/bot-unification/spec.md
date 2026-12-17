# OA 三套机器人体系合并：规格与分阶段实施方案

- 状态：负责人已审阅，D1–D12 全部按方案 A 拍板（见第 11 节）；D9 确认为缺陷，P0 用测试确认、P1 修复。P0、P1 在分支 `mimoxh/oa-bot-unify-p01` 实施，后续阶段另行派发。
- 基线：`develop` = `e561ba7eac8afa553e73450ace1f85c50989013f`。2026-12-17 运行 `git fetch --multiple --prune gitea origin` 后核对过：`gitea/develop` 与 `origin/develop` 都是这个 SHA，期间没有新提交。下文的行号都以这个 SHA 为准。
- 范围：只做分析，不改产品代码。文中「证据」指仓库内的文件路径和行号，或命令输出；凡是推断都标「推断」。
- 合并对象：Webhook 机器人、内置 AI Agent（内置模型与 Hermes）、Orca Bot。`Conversation.type = BOT` 的系统通知会话（审批助手、项目助手等）不在合并范围内，理由见 Out of Scope。

---

## 1. Problem Statement

OA 的 IM 里现在有三套各自独立的机器人：Webhook 机器人、内置 AI Agent、Orca Bot。三套都用 `User.isBot = true` 的影子账号出现在通讯录和会话里，但身份扩展表、配置页、权限判断、投递链路、主动推送、运行参数（模型 / 基座 / 思考强度）、工作状态气泡全都各写一套。具体后果：

1. **隐私规则散落在多处，每新增一个读取面都得记得同时处理三种机器人。** 例如，通讯录、全局搜索、`?to=` 打开单聊、联系人备注、业务选人各自拼了一遍「Webhook + AI 可见条件」，再另外拼一遍「Orca 可见条件」（见 3.4）。漏掉一种就会泄露，或者让本该看得到的机器人消失。负责人定下的三条私有隔离规则（2026-11-29、2026-12-05、2026-12-11）分别由三套代码实现，没有一个统一的位置去证明「三条同时成立」。
2. **投递入口不统一，行为不一致。** 用户发出的消息在 `src/app/(app)/messages/actions.ts` 里分成三段 `after()` 去调度（Webhook、AI、Orca 三个分发器）。不同发送入口触发的机器人类型并不相同：发文件和分享业务对象只触发 Webhook，分享网页链接触发 Webhook 和 AI，只有纯文本三类都触发（见 3.5）。每个分发器各自重新加载消息、各自判断防循环和私密支线，插件关闭时每条文本消息也要重复查三次应用开关。
3. **配置入口割裂。** 用户要在三个地方管理自己的机器人：「设置 → 我的 Webhook 机器人」、「设置 → AI 助手」（4 个页签），以及 Orca 的节点接入弹窗、`/orca` 工作台、通讯录授权弹窗和单聊里的模型切换器。AI Agent 还会在 `/studio` 的「Agent 与巡检」页签里再出现一次。
4. **主动推送重复实现。** 「内置 AI 助手主动发消息」（`AiAgentProactive*` 4 张表）和「Hermes 主动推送」（`AiHermesPush*` 3 张表）各有一套白名单、分钟 / 小时限流、24 小时去重和拉机器人进群的逻辑，代码几乎逐行对应（见 3.6）。
5. **类型判定靠关联关系推出来，有缺口。** `botKindOf` 遇到「有 isBot 但没有任何扩展行」的用户时一律当作 Webhook。被删除的 AI Agent 正好是这种情况（影子账号会保留），所以它的历史单聊会被标成「Webhook」类型（推断，见 3.2）。

负责人已经拍板把三套合并为一套统一体系。合并本身不能让任何一条既有的权限或隔离规则退化，Orca 关闭时也必须保持零侵入。

## 2. Solution

**总体思路：统一「机器人」这个概念以及围绕它的策略和管道，不强行合并三种机器人的后端存储。**

- **统一身份**：一个机器人 = 一个 `User(isBot = true)` + 恰好一个类型扩展（`WebhookConnector` / `AiAgent` / `OrcaBotVirtualUser → OrcaBot`）。这三张扩展表都已经和 User 一对一，所以 `User.id` 就是统一的机器人 ID，第一到第四阶段都不需要新表。
- **统一类型与能力**：新建 next-free 模块 `src/lib/bots/`。它定义 `BotKind`（`webhook | ai | orca`）、`BotRuntime`（`webhook | builtin | hermes | orca`，即现在的徽标口径），以及按类型声明的能力集合（单聊、群聊、私密支线、流式、工具、主动消息、运行参数、任务负责人、项目成员、外部会话记录等）。
- **统一访问策略**：所有「谁能看到 / 使用 / 管理 / 授权某个机器人」的判断都经过 `src/lib/bots/access.ts` 这一个门面。门面内部按类型委托给现有实现：Webhook 走 `createdById` 严格私有，AI 走 `visibility` 加 `canBindAgentProvider`，Orca 走 `ownership.ts` 的能力判定。规则本身不改写，只把散落在各处的拼装收拢到一处，再用一张覆盖三种类型的隐私矩阵测试锁住。
- **统一投递管道**：用户消息落库后，只调度一次 `dispatchBotMessage(messageId, origin)`。路由层统一加载消息和会话，统一做防循环、撤回、系统消息和私密支线这些守卫，再把消息交给各类型的适配器（Webhook 出站 HTTP、AI 进程内模型调用、Orca 指令队列）。机器人回复已经统一写入 `sendBotReplyMessage` / `appendMessage`，这一侧继续保持。主动推送合并成一套推送策略引擎，供内置主动消息和 Hermes 推送共用。
- **统一配置入口**：新增「设置 → 我的机器人」(`/settings/bots`)，集中列出本人能管理的所有机器人，按类型新建、编辑、启停和授权。「AI 模型服务 / Hermes 连接 / Hermes 接入」属于基础设施，仍留在 `/settings/ai`。Orca 节点接入仍在 `/settings/apps` 的插件弹窗里。旧 URL 永久重定向。
- **按阶段竖切、逐阶段合入、逐阶段可回滚**：第 0 到第 4 阶段零 schema 变更，回滚就是 `git revert`。第 5 阶段（物理合并推送表、可选的机器人注册表）是可选项，需要负责人拍板，并且要先拿到生产数据；如果做，按「只增不改、双写一个版本、下一版本再删旧表」的方式推进。

---

## 3. 现状盘点

### 3.1 规模（代码行数）

口径：非空行。下面的命令可以在本分支直接复现，输出是 2026-12-17 在 `e561ba7` 上的实测值。

```sh
loc(){ cat "$@" 2>/dev/null | grep -cv '^\s*$'; }
loc src/lib/im/webhook-*.ts src/app/api/im/webhooks/\[connectorId\]/*/route.ts src/app/\(app\)/settings/webhooks/*.ts* src/components/settings/webhook-bots.tsx src/components/im/webhook-run-config-bar.tsx src/components/im/webhook-typing-indicator.tsx src/components/im/run-options.tsx   # 3314
loc src/lib/ai/{admin,runtime,visibility,client,hermes,hermes-chat,hermes-profile-agents,persona,agent-route,secret,url,shared,stream-response,assist}.ts src/app/api/ai/agents/route.ts src/app/api/ai/agents/\[id\]/route.ts src/app/\(app\)/settings/ai/page.tsx src/app/\(app\)/settings/ai/actions.ts src/components/settings/ai-{settings,hermes,agent-guide,tool-picker}.tsx   # 5764
```

| 体系 / 子块 | 非空行 | 文件范围 |
|---|---:|---|
| Webhook 机器人（核心） | 3,314 | `src/lib/im/webhook-*.ts`、`/api/im/webhooks/[connectorId]/{reply,typing}`、`settings/webhooks`、`webhook-bots.tsx`、`webhook-run-config-bar.tsx`、`webhook-typing-indicator.tsx`、`run-options.tsx` |
| Orca 模型目录（服务于 Webhook 运行参数） | 2,004 | `src/lib/im/orca-catalog*.ts`、`/api/im/webhooks/orca-catalog/**`、`orca-catalog-panel.tsx`、`use-orca-catalog.ts` |
| AI Agent 核心（模型服务、Agent、运行时、设置页） | 5,764 | 见上面的命令 |
| 内置 AI 主动消息与巡检 | 3,065 | `src/lib/ai/agent-proactive*.ts`、`settings/ai/proactive-actions.ts`、`ai-agent-proactive.tsx` |
| Hermes 主动推送 | 985 | `src/lib/ai/hermes-push*.ts`、`ai-hermes-push.tsx` |
| Hermes 配对与 MCP | 2,894 | `src/lib/ai/hermes-pair*.ts`、`mcp.ts`、`/api/ai/hermes/pair/**`、`/api/ai/mcp`、`ai-hermes-pair.tsx`、`ai-mcp.tsx` |
| AI 日报（工作台） | 770 | `src/lib/ai/daily-report*.ts`、`/api/ai/daily-report`、`work/daily-report-*.tsx` |
| Orca Bot 的 IM / 身份 / 权限部分 | 9,233 | `src/lib/orca/{ownership,virtual-user,im-dm,session-chat,contacts,bot-identity,bot-member-cascade,group-bot-cascade,group-branch,group-branch-dispatch,native-groups,native-group-messaging,unbound-delivery,introducer,owner-deactivation,project-bot-members*,bot-model*,visible-bot-shared}.ts`、`src/components/orca/chat/*`、`bot-grant-dialog.tsx`、`/api/orca/bots/**` |
| Orca 插件全部（`src/lib/orca`、`src/components/orca`、`/api/orca`、`/orca` 页） | 38,189 | 盘点报告按另一种口径（含桥接脚本等）统计为 45,081 |
| IM 写路径 `src/lib/im/service.ts` | 982 | 三种机器人的分支都在这里汇合 |

盘点报告的数字（Webhook 3,335，`/Users/mimox/orca/workspaces/OA/oa-feature-inventory/feature-inventory/registry.md:28`）和上表口径不同，差异来自文件归属，不影响结论。

`isBot` 在 `src/` 与 `server/` 中（不含生成代码）出现 181 处，分布在 75 个文件里（命令：`grep -rn "isBot" src server --include=*.ts --include=*.tsx | grep -v generated | wc -l`）。

### 3.2 身份

| | Webhook 机器人 | 内置 AI Agent | Orca Bot |
|---|---|---|---|
| 影子账号 | `User.isBot = true`，邮箱 `bot-<hex>@webhook.bot.invalid`，角色 `webhook_bot`（`src/lib/im/webhook-admin.ts:8,92-110`） | 同上，`@ai.bot.invalid`，角色 `ai_bot`（`src/lib/ai/admin.ts:53,725-788`） | 同上，`orca-bot-<botId>@orca.bot.invalid`，角色 `orca_bot`，懒创建（`src/lib/orca/virtual-user.ts:42,80`；`src/lib/orca/bot-identity.ts:84-87`） |
| 扩展表 | `WebhookConnector.botUserId @unique`（`prisma/schema.prisma:1536-1561`） | `AiAgent.botUserId @unique`（`prisma/schema.prisma:1635-1668`） | `OrcaBotVirtualUser { botId @unique, userId @unique }` + `OrcaBot.virtualUserId @unique`（`prisma/schema.prisma:2383-2435,2572-2579`） |
| 由谁创建 | 用户在 OA 内创建 | 用户在 OA 内创建（Hermes 一键配对也可以自动创建） | 在 Orca 里创建，经桥接同步入库；`ownerUserId` 回填为节点接入人（`src/lib/orca/v3/ingest.ts:832-838`） |
| 所有者字段 | `createdById` | `createdById` | `ownerUserId ?? host.node.createdById`（`src/lib/orca/ownership.ts:230-242`） |
| 删除后 | 删除连接器，影子账号停用但保留（`webhook-admin.ts:170-179`） | 删除 Agent，影子账号停用但保留（`admin.ts:856-865`） | Bot 行删除时 `OrcaBotVirtualUser` 映射级联删除（`schema.prisma:2572-2579`），虚拟 User 保留，身份可从邮箱恢复，用于审计脱敏（`bot-identity.ts`） |
| 登录 | 都被 `getCurrentUser` 拦截（`src/lib/auth/dal.ts:43`） | 同左 | 同左 |
| 推送提醒 | 机器人账号不提醒（`src/lib/push/rules.ts:90`） | 同左 | 同左 |

现有的事实上的统一类型判定是 `BotKind = "webhook" | "hermes" | "ai" | "orca"` 和 `botKindOf`（`src/lib/ai/shared.ts:61-89`），被 11 个文件使用。`botKindOf` 对「有 isBot、没有任何扩展行」的用户返回 `"webhook"`（`shared.ts:84-88`）。AI Agent 删除后正是这种状态，所以 `peerBotKind` 会变成 `"webhook"`（`src/lib/im/queries.ts:63`）。**推断**：已删除 AI Agent 的历史单聊在界面上会显示成 Webhook 机器人的样式。没有在运行中的界面上验证过。

### 3.3 会话、消息与成员

- **会话锚点相同**：三种机器人的单聊都是 `Conversation.type = DIRECT`，`directKey = "uidA:uidB"`，对端是机器人影子账号（`prisma/schema.prisma:1376-1409`）。
- **消息记录来源不同**：
  - Webhook 和 AI 的回复是普通 `Message` 行，都经 `sendBotReplyMessage` → `appendMessage` 写入（`src/lib/im/service.ts:744-807`；调用方：`webhook-inbound.ts:118`、`ai/runtime.ts:292,396,584`、`orca/session-chat.ts:1502`）。AI 的流式回复先写一条占位消息，再节流更新这条消息并发 `message.updated`（`ai/runtime.ts:150-190`）。
  - **Orca 单聊不写 `Message`**：在 Orca 单聊里用普通输入框发消息会被拒绝（「请在 Orca 话题中发送消息」，`service.ts:596-600`）。页面用 `OrcaBotChatView` 替代 IM 的 ChatView（`src/app/(app)/messages/[id]/page.tsx:39-58`），读的是同步回来的 `OrcaSession` / `OrcaSessionEntry`（`schema.prisma:2437-2512`）。消息发出经 `sendOrcaSessionMessage` 入队 `session.send_message` 指令（`orca/session-chat.ts:200`）。Orca 的群聊场景（项目群话题、原生群聊、普通群私密支线）则以 `Message` 行回写（`session-chat.ts:1488-1510`、`group-branch-dispatch.ts`、`native-group-messaging.ts`）。
- **群成员**：
  - Webhook 和 AI 是普通 `ConversationMember`，**对全群成员可见**，回复也对全群公开。群成员列表只隐藏 Orca 成员（`src/lib/im/queries.ts:438-460`）。
  - 拉 Webhook 机器人进群：只有创建者本人可以（`service.ts:341-346`）；进群后群里任何人都能触发它（`webhook-outbound.ts:211-217` 的注释「群聊由创建者主动拉入后对群成员开放」）。
  - 拉 AI Agent 进群：对拉人者可见即可（`service.ts:335-339`）；只有能看到该 Agent 的发言人才会触发它（`ai/runtime.ts:138-140`）。
  - Orca Bot：成员行之外还有 `OrcaGroupBotMember` 覆盖层，只对能 view 该 Bot 的人可见，消息走私密支线伴生会话（`schema.prisma:3126-3171`；`service.ts:465-508`）。Orca 原生群聊只有所有者本人可见（`ownership.ts:225-228`）。
- **项目 / 任务**：只有 Orca Bot 能当项目成员（`ProjectOrcaBot`，`schema.prisma:2554-2569`）和任务负责人 / 协作人（`src/lib/pms/service.ts:115-155`）。PMS 对 Webhook 和 AI 机器人一律拒绝（`pms/service.ts:195,634`）。

### 3.4 权限点与可见性规则

权限点（`src/lib/permissions.ts`）：

| 权限点 | 位置 | 作用 |
|---|---|---|
| `webhook:use` | `permissions.ts:183-191` | 我的 Webhook 机器人与 Orca 模型目录按钮 |
| `ai:use` | `permissions.ts:193-197` | 使用可见 Agent、建个人模型服务和私有 Agent |
| `settings:ai` | `permissions.ts:212-217` | 系统级模型服务、共享 Agent；唯一能用系统级服务建 Agent 的权限 |
| `settings:orca_catalog` | `permissions.ts:211` | Orca 模型目录同步密钥与自定义模型 |
| `orca:view` / `orca:dispatch` / `orca:admin` | `permissions.ts:158-181` | Orca 插件 |
| 旧版角色兼容 | `permissions.ts:242,296-298` | 旧角色（version 1）只要非空，就自动附带 `webhook:use` 和 `ai:use` |
| 应用开关 | `permissions.ts:23-26` | `orca` 默认关闭（`defaultEnabled: false`）；`isOrcaPluginEnabled`（`src/lib/orca/guard.ts:34-36`） |

三套可见性规则，**超管在三套里都没有旁路**：

| 规则 | 实现 | 守护测试 |
|---|---|---|
| ① Webhook 严格个人私有 | `visibleWebhookBotWhere`（`webhook-admin.ts:60-66`）、`requireOwnedConnector`（`webhook-admin.ts:129-137`），所有管理操作按 `createdById` 过滤 | `tests/webhook/webhook-privacy.test.ts`（含超管隔离、存量单聊、运行参数、通讯录 / 选人） |
| ② AI Agent 创建边界 | `canBindAgentProvider` / `needsProviderSwitch` / `canManageAgent`（`src/lib/ai/admin.ts:189-222`）；可见性 `visibleAiAgentWhere` / `isAgentVisibleTo`（`src/lib/ai/visibility.ts:33-70`）：PRIVATE 只有创建者，ALL / ROLES 只能由 `settings:ai` 设定 | `tests/ai/agent-provider-scope.test.ts` |
| ③ Orca Bot 严格个人私有 | `OrcaBotCapability = view \| use \| manage \| grant`；所有者拥有全部能力，USE 授权得到 view + use，MANAGE 授权再加 manage，grant 只属于所有者（`src/lib/orca/ownership.ts:138-200`）；插件开关 + `use` 能力（`ownership.ts:213-219`） | `tests/orca/v5-privacy-matrix.test.ts` 及 `tests/orca/v5-*`、`*-qa-round*` |
| ④ Orca 插件默认关闭、零侵入 | 各入口先查 `isOrcaPluginEnabled`，查不到就早退（例如 `orca/contacts.ts:29`、`orca/im-dm.ts:37`、三个 Orca 分发器的第一行） | `tests/orca/plugin-acl-and-workflow.test.ts` 等 |

本地运行（2026-12-17）：`npx tsx --import ./tests/setup-tz.mjs --test --test-concurrency=1 tests/webhook/webhook-privacy.test.ts tests/ai/agent-provider-scope.test.ts tests/orca/v5-privacy-matrix.test.ts` 的结果是 `# tests 176 / # pass 176 / # fail 0`。

**规则分散的证据**（每个读取面都要同时拼两套条件）：

| 读取面 | Webhook + AI 条件 | Orca 条件 |
|---|---|---|
| 通讯录 | `visibleBotUserWhere(user)`（`src/app/(app)/contacts/page.tsx:49`） | 单独的 `loadContactsOrcaBots`（`contacts/page.tsx:55`；`src/lib/orca/contacts.ts:28-29`） |
| `?to=` 打开单聊 | `visibleBotUserWhere`（`src/lib/im/messages-nav.ts:46`） | 同一行追加 `orcaVirtualUserWhere`，并由插件开关控制 |
| 联系人备注 | `visibleBotUserWhere`（`src/lib/im/remarks.ts:64`） | 同一行追加 `orcaVirtualUserWhere`（**没有**插件开关条件；**推断**：插件关闭时虚拟用户仍可作为备注目标，因为 `orcaVirtualUserWhere` 只检查 Bot 访问权，`ownership.ts:202-204`） |
| 全局搜索 | `visibleBotUserWhere`（`src/app/api/search/route.ts:334`） | 另有 Orca 分组 |
| IM 选人 | `visibleBotUserWhere`（`src/lib/oa/server.ts:19`） | 不含 Orca（Orca 不进建群候选） |
| 发单聊 / 拉群校验 | `assertBotOwnership` 按 `orcaVirtualBot → aiAgent → webhookConnector` 的顺序分支（`src/lib/im/service.ts:309-347`） | 拉群另走 `canOperateGroupBot`（`service.ts:469-495`） |

### 3.5 投递链路

**入站（用户消息 → 机器人）**：Server Action 在事务提交后用 `after()` 调度（`src/app/(app)/messages/actions.ts:49-67`）：

| 发送入口 | Webhook | AI | Orca（项目群话题 / 原生群 / 私密支线） | 证据 |
|---|:-:|:-:|:-:|---|
| `sendMessage`（文本） | ✓ | ✓ | ✓ | `actions.ts:121-123` |
| `sendFileMessage` | ✓ | – | – | `actions.ts:331` |
| `shareRefToChat` | ✓ | – | – | `actions.ts:382` |
| `shareWebLinkToChat` | ✓ | ✓ | – | `actions.ts:421-422` |
| AI 动作网关代用户发消息（`ai/actions/domains/im.ts:314,383,451`）、消息转任务分享（`messages/task-actions.ts:121`） | – | – | – | 不调度任何机器人 |

各分发器各自加载消息、各自做守卫：

| 分发器 | 防循环 / 守卫 | 触发规则 |
|---|---|---|
| `dispatchMessageWebhooks`（`src/lib/im/webhook-outbound.ts:195-300`） | 发送者为空或是机器人、SYSTEM、已撤回、私密支线消息时不投递 | `shouldTriggerWebhook`（`webhook-outbound.ts:35-56`）：单聊总是触发，但只对创建者生效（`:215`）；群聊看 `triggerMode` 是 `all` 还是「@ / @所有人 / 回复 / 话题」 |
| `dispatchAiReplies`（`src/lib/ai/runtime.ts:117-145`） | 发送者为空、是机器人、已停用，消息已撤回、不是 TEXT、是私密支线时不触发 | `shouldTrigger`（`runtime.ts:106-114`）：单聊总是触发；群聊看「@ / 回复 / 话题」，**不响应 @所有人**；发言人必须能看到该 Agent |
| `dispatchProjectGroupOrcaMentions` / `dispatchNativeGroupMessage` / `dispatchGroupBranchMessage`（`orca/session-chat.ts:1049`、`native-group-messaging.ts:88`、`group-branch-dispatch.ts:50`） | 每个都单独查一次 `isOrcaPluginEnabled` | 项目群里 @ 了 `allowProjectIm` 的 Bot；原生群里 @ 成员 Bot；普通群里 @ 私有 Bot |

**出站（机器人 → 用户）**：

| | 传输方式 | 回复写入 | 工作状态 | 日志 |
|---|---|---|---|---|
| Webhook | OA 主动 POST 外部 URL（签名、5 秒超时、拒绝内网地址，`webhook-outbound.ts:77-160`）；外部回调 `POST /api/im/webhooks/<id>/reply` 和 `/typing`（Bearer Token） | `sendBotReplyMessage` | `bot.status` 事件，进程内存储（`src/lib/im/webhook-bot-status.ts:25-31`，`globalThis` Map） | `WebhookDeliveryLog`，每个机器人保留 200 条 |
| AI | 进程内流式调用模型（`ai/client.ts`），工具以提问人的权限执行 | 占位消息加流式更新 | `ai.status` 事件；停止生成依赖进程内的 `runs` Map（`runtime.ts:55`） | 无专门日志；写操作走动作网关的草稿表 |
| Orca | `OrcaCommand` 队列，桥接拉取（`enqueueOrcaCommand` 必须在 `runSqliteImmediateTx` 内调用，见 AGENTS.md 规则表）；回执进入 `handleSessionOrItemCommandComplete`（`session-chat.ts:1260`） | 单聊：会话投影；群聊：`sendBotReplyMessage` | 复用 Webhook 的 `bot.status` 存储（`session-chat.ts:19-24` 引入了 `webhook-bot-status`） | `OrcaCommand` 行 |

**运行参数（每次请求的模型 / 基座 / 思考强度）有三个互不相干的概念**：

- `WebhookConversationConfig`：会话级配置，作用于会话内所有 Webhook 机器人（`schema.prisma:1566-1574`）；
- `AiConversationState.modelOverride` + `sessionEpoch`：会话 × 机器人（`schema.prisma:1695-1708`）；
- `OrcaBot.agent/model/effort`：Bot 全局设置，经 `bot.set_model` 指令修改（`schema.prisma:2408-2414`；`src/lib/orca/bot-model.ts`）。

### 3.6 定时推送与主动消息

| 链路 | 触发方 | 表 | 投递实现 | 证据 |
|---|---|---|---|---|
| 内置 AI 主动消息 / 定时巡检 | OA 调度器，运行在 realtime 进程里（`server/realtime.ts:654`，可用 `AI_PROACTIVE_SCHEDULER=off` 关闭） | `AiAgentProactiveConfig/Target/Task/Log`（`schema.prisma:1995-2095`） | `deliverInTx`：去重槽 → 分钟 / 小时限流 → 确保单聊或拉机器人进群 → `appendMessage`（`src/lib/ai/agent-proactive.ts:308-360`） | 只适用于非 Hermes 的 Agent（`agent-proactive.ts:96`） |
| Hermes 主动推送 | 外部 Hermes 的定时任务调用 OA 的 MCP `send_message` | `AiHermesPushConfig/Target/Log`（`schema.prisma:1943-1990`） | `deliver`：流程同上（`src/lib/ai/hermes-push.ts:486-560`）；两边的常量也是同一份（`agent-proactive-shared.ts` 从 `hermes-push-shared.ts` 改名重导出） | — |
| 无人值守写操作 | 巡检运行中产生的动作 | `AiActionDraft/Plan.source = "schedule"` | 只生成待拍板卡，发到所有者与该 Agent 的单聊（AGENTS.md #66 Phase 3） | — |
| AI 日报 | **不是推送**：工作台卡片按需拉取，流式返回 | 无表 | `POST /api/ai/daily-report`（`src/app/api/ai/daily-report/route.ts:18-40`） | — |
| Webhook 主动消息 | 外部系统随时调用 `/reply`，只能发到机器人所在的会话 | 复用 `WebhookDeliveryLog` | `webhook-inbound.ts` | — |
| Orca 主动消息 | Bot 在话题上主动发出的后续消息，由桥接同步回来 | Orca 会话表 | 写回私密支线 / 原生群（`group-branch-dispatch.ts:258`、`v3/ingest.ts:852`） | — |

### 3.7 配置页与入口

| 入口 | 内容 | 权限 | 证据 |
|---|---|---|---|
| 设置 → 我的 Webhook 机器人 `/settings/webhooks` | 机器人列表与表单、投递日志、Orca 模型目录按钮 | `webhook:use` | `src/app/(app)/settings/webhooks/page.tsx:36`；导航 `src/components/settings/settings-nav.tsx:20` |
| 设置 → AI 助手 `/settings/ai` | 4 个页签：Agent（含主动消息面板）/ Hermes 连接 / 模型服务（含能力模型）/ Hermes 接入（MCP、推送、配对） | `ai:use` 或 `settings:ai` | `src/app/(app)/settings/ai/page.tsx:17-24`；导航 `settings-nav.tsx:21` |
| 设置 → 应用管理 → Orca 节点接入弹窗 | 节点配对 | `settings:apps` + `orca:admin` | `src/app/(app)/settings/apps/page.tsx:19,92` |
| `/orca` 工作台 | 总览、项目、Bot 事项等 | 所有者投影或成员中心 | `src/app/(app)/orca/page.tsx:17-71`；导航栏 `src/components/shell/app-rail.tsx:313` |
| 通讯录 Orca 分组 + 授权弹窗 | Bot 授权（USE / MANAGE） | Bot 所有者 | `contacts/page.tsx:55-58`；`src/components/orca/bot-grant-dialog.tsx` |
| 单聊输入框模型切换器 | Orca Bot 切换基座 / 模型 / 思考强度 | manage 能力 | `src/components/orca/chat/bot-model-switcher.tsx` |
| `/studio` → Agent 与巡检 | Agent 列表与巡检任务 | `ai:use` | `src/app/(app)/studio/page.tsx:25,42-44` |
| 聊天页运行参数条 | Webhook 会话级运行参数 | 机器人创建者 | `src/components/im/webhook-run-config-bar.tsx` |

`src/` 里共有 50 处字面引用 `/settings/webhooks` 或 `/settings/ai`（命令：`grep -rn "settings/webhooks\|settings/ai" src --include=*.ts --include=*.tsx | grep -v generated | wc -l`）。`mobile/` 和 `desktop/` 的壳代码里没有引用。

### 3.8 对外契约（不能破坏）

- Webhook 出站 payload（`event: "im.message.created"`，请求头 `X-OA-Webhook-Id / X-OA-Delivery-Id / X-OA-Timestamp / X-OA-Signature`，`reply.endpoint` / `typingEndpoint`）：`webhook-outbound.ts:104-112,262-298`。
- Webhook 回调端点 `POST /api/im/webhooks/<connectorId>/reply|typing`。
- `POST /api/ai/agents`、`PUT /api/ai/agents/[id]`（`src/lib/ai/agent-route.ts`）。
- Hermes 侧：`/api/ai/mcp`（会话令牌和推送工具）、`/api/ai/hermes/pair/**`（配对脚本里写死了这些路径）。
- Orca 桥接端点 `/api/orca/bridge/**`；仍保留的 Bot 端点 `/api/orca/bots`、`/api/orca/bots/[id]`、`/model`、`/chats`。**不依赖**第二轮简化要删除的 15 个端点（其中与 Bot 相关的有 `bots/[id]/grants`、`bots/[id]/topics`、`bots/items/reply`、`projects/[projectId]/bot-members`）。

### 3.9 数据库迁移路径（桌面与生产共用）

- 桌面一体包和 Docker / NAS 生产环境用同一套迁移：`desktop/migrations/NNNN_*.sql`（目前 0001–0037，外加快照 `schema.prisma`，共 38 个文件），在启动时由 `server/desktop/migrate.ts` 执行。Docker 的 `CMD ["node", "oa-standalone.mjs"]`（`Dockerfile:70`）会进入 `server/standalone/main.ts:96` 的 `migrate(...)`。
- `migrate.ts` 只会向前执行。执行前先用 `VACUUM INTO` 备份到 `backupDir`，然后逐个文件在事务里执行，并检查外键（`server/desktop/migrate.ts:95-125`）。**没有 down 迁移**，回滚只能靠「旧代码能容忍新增的结构」或者「恢复备份文件」。
- 生成方式：先改 `prisma/schema.prisma`，再运行 `node scripts/desktop/migration.mjs`（`--check` 用于 CI 检查），之后手工补充回填 SQL，并照 `tests/orca/migration-0037.test.ts` 写一个等价性测试。

---

## 4. 统一领域模型

### 4.1 术语

| 术语 | 定义 |
|---|---|
| **机器人（Bot）** | `User(isBot = true)` 加上恰好一个**类型扩展**。机器人 ID 就是 `User.id`（下文写作 `botUserId`）。 |
| **类型（BotKind）** | `webhook` \| `ai` \| `orca`。由扩展表决定，创建之后不能改。 |
| **运行时（BotRuntime）** | `webhook` \| `builtin` \| `hermes` \| `orca`。`ai` 类型按 `AiProvider.kind` 再细分为 `builtin` 和 `hermes`。界面徽标沿用现在的口径（`BOT_KIND_BADGE`，`ai/shared.ts:63-77`）。 |
| **所有者（Owner）** | webhook 取 `WebhookConnector.createdById`；ai 取 `AiAgent.createdById`；orca 取 `OrcaBot.ownerUserId ?? 节点接入人`。 |
| **共享方式（Sharing）** | webhook 无；ai 为 `visibility = ALL / ROLES`（只有 `settings:ai` 能设）；orca 为 `OrcaBotGrant(USE / MANAGE)`（只有所有者能授）。 |
| **能力（BotCapability）** | `view` / `use` / `manage` / `grant`，沿用 Orca 的词汇（`ownership.ts:131-138`）。三种类型都映射到这四个能力上，见 4.3。 |
| **特性（BotFeature）** | 类型具备哪些行为，见 4.2。决定界面显示什么、投递时调用哪个适配器。 |
| **传输（Transport）** | 机器人收消息的方式：`http_push`（webhook）、`in_process_llm`（ai）、`command_queue`（orca）。 |
| **会话记录来源（TranscriptSource）** | `im_messages`（webhook、ai，以及 orca 的群聊）或 `external_session`（orca 单聊）。 |

### 4.2 类型与特性矩阵

这张表就是「差异如何放进统一模型」的答案：差异不再写成散落各处的 `if`，而是写成静态声明，代码里只有一份 `BOT_FEATURES`。

| 特性 | webhook | ai（builtin / hermes） | orca |
|---|:-:|:-:|:-:|
| `dm` 单聊 | ✓ | ✓ | ✓（`external_session`，多话题） |
| `group` 进普通群（对全群可见） | ✓（只有所有者能拉） | ✓（对拉人者可见即可） | – |
| `group_private_branch` 私密支线 | – | – | ✓ |
| `native_group` Orca 原生群 | – | – | ✓ |
| `project_im_thread` 项目群话题 | – | – | ✓（`allowProjectIm`） |
| `streaming` 流式回复 | –（typing + reply） | ✓ | –（状态气泡 + 回执） |
| `tools` / 动作网关 | – | ✓（hermes 经 MCP） | – |
| `proactive` 主动消息 | ✓（外部随时 `/reply`） | ✓（builtin 走调度器，hermes 走 MCP 推送） | ✓（桥接同步回来的后续消息） |
| `run_options` 运行参数 | 会话级（所有 webhook 共用） | 会话 × 机器人 | Bot 全局（异步指令） |
| `task_assignee` / `project_member` | – | – | ✓ |
| `plugin_gated` | – | – | ✓（`orca` 应用开关） |
| 触发方式（群） | @、@所有人、回复、话题，或 `triggerMode = all` | @、回复、话题，且发言人必须能看到该 Agent | @（按场景） |

### 4.3 能力映射（统一访问策略的唯一定义）

| 能力 | webhook | ai PRIVATE | ai ALL / ROLES | orca（插件开启时；关闭时一律没有任何能力） |
|---|---|---|---|---|
| `view` | 所有者 | 有 `ai:use` 的创建者 | 有 `ai:use`（ROLES 还要求角色匹配）的人，且 Agent 与服务都已启用 | 所有者、USE / MANAGE 被授权人 |
| `use` | 所有者（单聊）；在群里任何群成员都能触发 | 同 view | 同 view | 同 view |
| `manage` | 所有者 | 创建者；改服务绑定时还要过 `canBindAgentProvider`；`needsProviderSwitch` 时只能停用或删除 | `settings:ai` | 所有者、MANAGE 被授权人 |
| `grant` | 无（不能授权） | 无（共享只能经 `visibility`，且由 `settings:ai` 设置） | 同左 | 只有所有者 |
| 超管旁路 | 无 | 无 | 无（只要有 `settings:ai` 就能管理，与超管身份无关） | 无 |
| 群成员可见性 | 对全群可见 | 对全群可见 | 对全群可见 | 只对有 view 能力的人可见 |

**实现约束**：这张表只是给现有实现建一个索引，并不重新实现。`access.ts` 的 webhook 分支调用 `visibleWebhookBotWhere` / `requireOwnedConnector`，ai 分支调用 `visibleAiAgentWhere` / `isAgentVisibleTo` / `canManageAgent`，orca 分支调用 `orcaBotCapabilityWhere` / `hasOrcaBotCapability`，并且继续通过 `VisibleBotId` / `VisibleBotIds` 签发（AGENTS.md 规则表：`oa/visible-bot-fields`、`oa/no-brand-cast`）。

### 4.4 模块接口（第 1、2 阶段落地）

```ts
// src/lib/bots/bots-shared.ts（客户端安全；`botKindOf`、徽标、特性表从 ai/shared.ts 迁来，ai/shared.ts 保留重导出）
export type BotKind = "webhook" | "ai" | "orca";
export type BotRuntime = "webhook" | "builtin" | "hermes" | "orca";
export type BotCapability = "view" | "use" | "manage" | "grant";
export type BotFeature = "dm" | "group" | "group_private_branch" | "native_group" | "project_im_thread"
  | "streaming" | "tools" | "proactive" | "run_options" | "task_assignee" | "project_member" | "plugin_gated";
export const BOT_FEATURES: Record<BotKind, readonly BotFeature[]>;
/** 已删除的 AI 机器人或 Webhook 机器人返回 { kind: null, runtime: "deleted" }，不再被当成 webhook */
export function botRuntimeOf(user: BotUserShape): BotRuntime | "deleted" | null;

// src/lib/bots/access.ts（server-only）
export type BotViewer = { id: string; permissions: readonly string[]; roles: readonly { id: string }[] };
/** 通讯录 / 搜索 / ?to= / 备注 / 选人共用：viewer 能 view 的机器人影子账号；插件关闭时不包含 orca 分支 */
export function viewableBotUserWhere(viewer: BotViewer, opts: { orcaEnabled: boolean; kinds?: readonly BotKind[] }): Prisma.UserWhereInput;
export async function loadBotRefs(client: DbClient, botUserIds: readonly string[]): Promise<Map<string, BotRef>>;
export async function botCapabilities(client: DbClient, viewer: BotViewer, botUserIds: readonly string[]): Promise<Map<string, ReadonlySet<BotCapability>>>;
/** 取代 im/service.ts 的 assertBotOwnership；各类型原有的报错文案原样保留（测试断言依赖这些文案） */
export async function assertBotUsable(client: DbClient, viewer: BotViewer, botUserIds: readonly string[],
  opts: { context: "direct" | "group"; requireEnabled?: boolean; notFoundMessage?: string }): Promise<void>;

// src/lib/bots/dispatch.ts（server-only，第 2 阶段）
export type BotMessageOrigin = "text" | "file" | "share_ref" | "share_link";
export async function dispatchBotMessage(messageId: string, origin: BotMessageOrigin, client?: DbClient): Promise<void>;
interface BotDispatchAdapter {
  kind: BotKind;
  origins: ReadonlySet<BotMessageOrigin>;   // 第 2 阶段照搬 3.5 的矩阵，不改变行为
  handle(ctx: BotDispatchContext): Promise<void>; // 永不抛出；错误由路由层逐个兜住
}
```

### 4.5 会话与消息模型（结论）

- 会话锚点统一用 `Conversation`。单聊是 `DIRECT` + 机器人对端，群聊是 `GROUP` + 成员行（Orca 另有 `OrcaGroupBotMember` 覆盖层）。不新增会话类型，也不复用 `Conversation.type = BOT`。
- 消息记录来源作为类型特性保留：webhook 和 ai 用 `im_messages`，orca 单聊用 `external_session`。**不把 Orca 会话条目镜像成 `Message` 行**（待拍板 D5，推荐不镜像）。
- 机器人写消息只有一个入口：`sendBotReplyMessage` / `appendMessage`（已经是这样）。主动消息也只经过它们。
- 群成员可见性按 4.3 的最后一行，只有 orca 隐藏。

### 4.6 成员与群聊关系（结论）

- 拉机器人进群、移出群统一调用 `assertBotUsable(context: "group")`。orca 仍然走 `canOperateGroupBot` + `OrcaGroupBotMember`，进群不发公开系统消息（`service.ts:497-507`）。
- 退群和解散时只数真人（`service.ts:543-551`），这一点不变。
- 「Webhook / AI 机器人在群里对全群可见」与「Orca 私有」并存，作为类型差异保留（待拍板 D4，推荐保持）。

---

## 5. 配置与权限

### 5.1 统一入口：「设置 → 我的机器人」`/settings/bots`

| 区块 | 显示条件 | 内容 | 复用的现有组件 / 服务 |
|---|---|---|---|
| 我的机器人（总列表） | 有 `webhook:use`，或有 `ai:use`，或（插件开启且本人拥有或被授权 Bot） | 一张表列出本人**能 manage** 的机器人：类型徽标、启停、最近活动；另外列出「对我开放、可使用」的机器人（只读，可去聊天） | `listOwnedWebhookConnectors`、`loadAiSettings`、`loadContactsOrcaBots` |
| 新建机器人 | 按类型分别受权限控制 | 先选类型：Webhook（需 `webhook:use`）/ AI 助手（需 `ai:use`；只有 `settings:ai` 能选系统级服务）/ Orca（插件开启 + `orca:admin`，跳到节点接入，Bot 由 Orca 同步） | `NewWebhookBotButton`、`NewAgentButton`、`PairNodeDialog` |
| 机器人详情抽屉 | 本人对该机器人有 `manage` | 页签按特性显示：基本信息、连接（Webhook URL / 密钥 / Token；AI 的服务、模型、人设、工具）、运行参数、主动消息（`proactive` 特性）、授权（只有 orca 显示，只有所有者可见）、投递日志（webhook） | `webhook-bots.tsx` 表单、`ai-settings.tsx` Agent 表单、`ai-agent-proactive.tsx`、`ai-hermes-push.tsx`、`bot-grant-dialog.tsx`、`bot-model-switcher.tsx` |
| 共享 Agent 管理 | `settings:ai` | 系统级共享 Agent（ALL / ROLES） | 现有共享 Agent 列表 |
| Orca 模型目录 | `webhook:use`（只读）/ `settings:orca_catalog`（管理） | 跟着 Webhook 区块 | `OrcaCatalogButton` |

留在原处的：

- `/settings/ai` 改名为「AI 模型服务」，保留「Hermes 连接 / 模型服务 / Hermes 接入」三个页签，去掉「Agent」页签（迁到 `/settings/bots?kind=ai`）。引导流程 `?tab=providers&new=provider&then=agent` 保存后改为回到 `/settings/bots?new=ai&provider=<id>`。
- `/settings/apps` 的 Orca 节点接入弹窗不变（插件级管理）。
- `/orca` 工作台不变（研发协同，不是机器人配置）；工作台里 Bot 的配置类操作链接到 `/settings/bots`。
- `/studio`「Agent 与巡检」不变（治理与运行视图），数据来自与 `/settings/bots` 同一套服务。

旧 URL：`/settings/webhooks` → `/settings/bots?kind=webhook`；`/settings/ai`（不带 tab，或 `tab=agents`）→ `/settings/bots?kind=ai`。两条都**永久保留**重定向（成本极低，详见 D10）。`settings-nav.tsx:20-21` 的两项合并为「我的机器人」加「AI 模型服务」。`me-links.ts`（`tests/mobile/me-links.test.ts`）里的链接同步更新。

### 5.2 四条规则怎样同时满足（逐条论证）

| 规则 | 统一后的保证方式 | 不退化的证明（测试） |
|---|---|---|
| ① Webhook 严格私有 | `/settings/bots` 的 Webhook 数据只经 `listOwnedWebhookConnectors(db, user.id)` 加载；详情和操作沿用 `requireOwnedConnector`；webhook 的 `grant` 恒为空，界面上不出现授权入口；超管走同一条路径 | `webhook-privacy.test.ts` 全部保留；新增 `tests/bots/privacy-matrix.test.ts`：超管或他人打开 `/settings/bots` 时 DTO 里没有他人 Webhook 的 id、名称、URL 掩码、Token 前缀 |
| ② AI 创建边界 | 新建 AI 机器人的表单仍调用 `createAgent` / `updateAgent` → `validateAgentInput` → `assertAgentProvider`（`admin.ts:202-217`）；可选服务列表仍来自 `loadAiSettings`（普通成员拿不到系统级服务，`admin.ts:1079`） | `agent-provider-scope.test.ts` 全部保留；页面接线测试断言 `/settings/bots` 的 AI 表单 props 里没有系统级服务 |
| ③ Orca 严格私有 | Orca 区块只经 `loadContactsOrcaBots`（`accessibleBotWhere`）加载；授权只在 `isOwner` 时渲染；继续使用 `VisibleBotId` 品牌类型；插件关闭时完全不查询 | `v5-privacy-matrix.test.ts` 全部保留，并在新矩阵里加入 `/settings/bots` 这个读取面 |
| ④ 插件零侵入 | `access.ts` 的 orca 分支、`dispatch.ts` 的 orca 适配器、`/settings/bots` 的 Orca 区块都先读一次 `isOrcaPluginEnabled`，再懒加载 `src/lib/orca/*`（沿用 `ownership.ts:214` 的 `await import` 写法） | 新增测试：插件关闭时，三个入口都不触发 Orca 表查询（用 Prisma 查询事件计数断言 `orca*` 模型零访问），页面和导航上没有 Orca 字样 |

### 5.3 权限点

推荐**不新增、不合并权限点**（待拍板 D3）：`webhook:use`、`ai:use`、`settings:ai`、`settings:orca_catalog`、`orca:*` 保持原样，`/settings/bots` 按区块分别判断。理由：旧版角色兼容逻辑（`permissions.ts:296-298`）和角色数据都依赖这些键；合并成 `bot:use` 需要改角色数据，还会把「能用 Webhook」和「能用 AI」这两个本来独立的开关绑在一起。

---

## 6. 投递链路

### 6.1 入站：一个调度入口，多个类型适配器

```
Server Action（sendMessage / sendFileMessage / shareRefToChat / shareWebLinkToChat）
  └─ 事务提交 → scheduleBotDispatch(messageId, created, origin)    // 替换 actions.ts:49-67 的三个 schedule*
       └─ after(() => dispatchBotMessage(messageId, origin))
            ├─ 只加载一次：message（sender.isBot / active、type、recalledAt、orcaBranchBotId、mentions、replyTo / threadRoot 的发送人）、conversation（type、studio、bizType）、orcaEnabled
            ├─ 公共守卫：发送者为空 / 发送者是机器人 / 发送者已停用 / SYSTEM / 已撤回 → 结束
            ├─ webhook 适配器（origins: text, file, share_ref, share_link）：私密支线消息跳过；按 shouldTriggerWebhook 选目标 → deliverWebhook → writeDeliveryLog
            ├─ ai 适配器（origins: text, share_link；只接 TEXT）：私密支线消息跳过；shouldTrigger + isAgentVisibleTo → runAgentReply
            └─ orca 适配器（origins: text；orcaEnabled 为假时不加载任何 orca 模块）：项目群话题 / 原生群 / 私密支线三个现有分发器，按顺序执行
```

- 第 2 阶段**严格照搬** 3.5 的矩阵，不改变任何行为。是否让文件或分享消息也触发 AI / Orca 属于产品决定（D6）。
- 每个适配器的错误单独捕获，一个失败不影响其他。路由层统一记录 `[bots] dispatch failed kind=… messageId=…` 日志，日志里不带正文。
- 三个 Orca 分发器保留现有签名，另外新增可选的预加载上下文参数，避免重复查询；插件开关只查一次。
- 代用户发出的消息（AI 动作网关、任务分享）继续不触发机器人，在路由层写明白：只有 Server Action 的四个入口会调度。

### 6.2 出站：统一写入与统一状态

- 写入：不变，仍是 `sendBotReplyMessage` / `appendMessage`。
- 工作状态：把 `webhook-bot-status*.ts` 搬到 `src/lib/bots/status*.ts`（原文件保留重导出），作为三类机器人共用的「工作中」状态。AI 的 `ai.status` 事件保持不变（客户端依赖它来显示停止按钮）。是否让 AI 也写入统一状态，放到第 4 阶段再评估。进程内存储的多实例局限照旧（见风险 R7）。
- 运行参数：定义统一接口 `BotRunOptionsProvider { read(conversationId, botUserId), write(...) }`，存储仍按类型分开（3.5 列出的三个概念）。聊天页的参数条改成一个组件，按类型渲染。这一项放在第 3 阶段和配置入口一起做，也可以延后（不影响前后阶段）。

### 6.3 定时推送与主动消息怎么挂上去

| 链路 | 结论 |
|---|---|
| 内置 AI 主动消息 / 定时巡检 | **保留**，作为 `ai(builtin)` 的 `proactive` 特性。投递改为调用统一推送引擎 `deliverBotPush`（第 4 阶段）。调度器仍在 realtime 进程里。 |
| Hermes 主动推送 | **保留**，作为 `ai(hermes)` 的 `proactive` 特性。MCP 工具签名不变（对外契约），内部的 `deliver` 改调 `deliverBotPush`。 |
| 统一推送引擎 `src/lib/bots/push.ts` | 第 4 阶段只做代码合并，不动表：`deliverBotPush(tx, store, { botUserId, target, text, dedupKey, source, limits })`，其中 `store` 是两个适配器（`AiAgentProactive*`、`AiHermesPush*`），共用目标解析、限流、去重、拉机器人进群、`appendMessage` 和日志回填这些步骤。物理合表是可选的第 5a 阶段（D7）。 |
| AI 日报 | **不纳入**机器人体系：它是工作台的按需功能，不推送（D8）。 |
| Webhook / Orca 主动消息 | 不变：前者经 `/reply`，后者经桥接同步回写，都已经通过统一写入口。 |
| 无人值守写操作 | 不变：仍然只生成待拍板卡（`isUnattendedContext`）。 |

---

## 7. 迁移与兼容

### 7.1 总原则

1. 第 0 到第 4 阶段**零 schema 变更**：`node scripts/desktop/migration.mjs --check` 必须保持干净，不新增 `desktop/migrations/*.sql`。回滚就是 `git revert` 对应的提交，数据不受影响。
2. 任何 schema 变更（只在第 5 阶段）都只增不改：新列可为空或有默认值；新表不加反向的必填外键；第一个版本双写，下一个版本再切换读取，第三个版本才删旧表（删除本身单独一个迁移，不可逆，由 `migrate.ts` 的 `VACUUM INTO` 备份兜底）。这样回滚到上一个镜像时，旧代码面对的只是多出来的表和列，Prisma 不会报错（推断：Prisma 客户端只读写自己 schema 里声明的列，多出来的可空列不影响它）。
3. 对外契约（3.8）在所有阶段都不变。
4. 遵守 AGENTS.md 规则表（`oa/visible-bot-fields`、`oa/no-brand-cast`、`oa/client-boundary`、`oa/server-only-marker`、`OrcaWriteTx` 等）。新的项目说明写进 `docs/agents/`（no-prose 合入后的位置），不写进 AGENTS.md 正文。

### 7.2 各类数据怎么处理

| 对象 | 处理 |
|---|---|
| `User.isBot` 与三张扩展表 | 保留，作为统一身份的存储。不改列，不迁数据。 |
| `WebhookConnector` / `WebhookConversationConfig` / `WebhookDeliveryLog` | 保留原样。 |
| `AiProvider` / `AiAgent` / `AiHermesProfile` / `AiConversationState` / MCP 与配对相关表 | 保留原样。 |
| `OrcaBot` 及全部 Orca 表 | 保留原样（Orca 的 25 轮 QA 加固都建立在这些表上）。 |
| `AiAgentProactive*`（4 张）+ `AiHermesPush*`（3 张） | 第 4 阶段只合并代码。第 5a 阶段（可选）新建 `BotPushPolicy` / `BotPushTarget` / `BotPushLog`，回填后双写，`AiAgentProactiveTask` 迁成 `BotPushTask`，或者保留原表只改外键语义（第 5a 阶段开工前再细化）。 |
| 会话、消息 | 不迁移。 |
| 权限点 | 不变（D3）。 |
| 角色 `webhook_bot` / `ai_bot` / `orca_bot` | 保留。`NON_ASSIGNABLE_ROLE_KEYS`（`admin.ts:55`）不变。 |

### 7.3 旧入口与旧 API

| 旧入口 | 处理 |
|---|---|
| `/settings/webhooks` 页 | 第 3 阶段起改为重定向到 `/settings/bots?kind=webhook`；其中的 Server Action（`settings/webhooks/actions.ts`）继续供新页面调用，第 6 阶段再挪到 `settings/bots/actions/*` 并保留重导出。 |
| `/settings/ai` 的 Agent 页签 | 重定向到 `/settings/bots?kind=ai`；其余页签保留。 |
| `assertBotOwnership`、`visibleBotUserWhere`、`visibleWebhookBotWhere` 的调用方 | 第 1 阶段改为调用 `access.ts`；`visibleBotUserWhere` 保留为一行转调（标注 deprecated），第 6 阶段删除。 |
| `scheduleWebhooks` / `scheduleAiReplies` / `scheduleOrcaMentions` | 第 2 阶段由 `scheduleBotDispatch` 取代。 |
| `/api/im/webhooks/*`、`/api/ai/agents*`、`/api/ai/mcp`、`/api/ai/hermes/pair/**`、`/api/orca/bridge/**`、`/api/orca/bots{,/[id],/[id]/model,/[id]/chats}` | **全部保留**（对外契约，或前端在用）。不新增 `/api/bots/*` 对外端点（D10 附带说明）。 |
| 第二轮简化要删除的 4 个 Bot 端点 | 规格不依赖它们；相关功能只走 `src/app/(app)/orca/actions.ts` 的 Server Action。 |

### 7.4 分阶段步骤、回滚点与工单草案

阶段之间的依赖：P0 → P1 → P2；P1 → P3；P2 → P4；P4 → P5a（可选）；P3、P4 → P6。P3 与 P2 可以并行。

开工前提：第一轮简化（`mimoxh/oa-simplify-r1`，改动了 `webhook-outbound.ts`、`ai/shared.ts`、`agent-proactive-shared.ts`、`orca/im-dm.ts`、`im/queries.ts` 等）、第二轮简化（删除 15 个 `/api/orca` 端点并改造 `tests/orca/v5-harness.ts`）和 no-prose 都已合入 develop，然后在新的 develop 上复核本规格引用的行号。

#### P0 特征化测试（只加测试）

- **工单 P0-1：三类机器人隐私矩阵测试**
  - 阻塞：无（简化两轮合入后开工）。
  - 交付的行为：新增 `tests/bots/privacy-matrix.test.ts`。角色包括：所有者、他人、超管、`settings:ai` 管理员、Orca USE / MANAGE 被授权人、已收回授权者、插件关闭。对每种机器人逐一断言这些读取面：通讯录、搜索、`?to=`、备注、IM 选人、发单聊、拉群、群成员列表、设置页 DTO。断言内容是当前行为（包括 3.4 里「备注不看插件开关」这类现状，标为 `todo` 待确认）。
  - 回滚点：删除测试文件。
- **工单 P0-2：投递矩阵特征化测试**
  - 阻塞：无。
  - 交付的行为：新增 `tests/bots/dispatch-matrix.test.ts`，锁定 3.5 的「入口 × 类型」矩阵、各类型的防循环规则、私密支线规则，以及 @所有人 只触发 webhook 的差异。外部调用用 stub（Webhook 用本地 HTTP 接收端，AI 用 SSE mock，Orca 断言 `OrcaCommand` 入队）。
  - 回滚点：删除测试文件。
- **工单 P0-3：身份不变量测试**
  - 阻塞：无。
  - 交付的行为：断言每个 `isBot` 用户最多只有一种扩展；记录已删除 AI 机器人被 `botKindOf` 判成 `webhook` 的现状（标 `todo: P1-2`）。
  - 回滚点：删除测试文件。

#### P1 统一类型与访问策略（零迁移）

- **工单 P1-1：`src/lib/bots/bots-shared.ts` 与 `access.ts` 门面**
  - 阻塞：P0-1。
  - 交付的行为：实现 4.4 的接口；`ai/shared.ts` 改为重导出 `BotKind` 和 `botKindOf`（对外类型不变，新增 `BotRuntime`）；`access.ts` 按 4.3 委托给现有实现。
  - 回滚点：revert。没有调用方切换之前不影响任何行为。
- **工单 P1-2：读取面切换到门面**
  - 阻塞：P1-1。
  - 交付的行为：`contacts/page.tsx`、`api/search/route.ts`、`im/messages-nav.ts`、`im/remarks.ts`、`oa/server.ts` 改用 `viewableBotUserWhere`；`im/service.ts` 的 `assertBotOwnership` 改用 `assertBotUsable`（文案逐字保留）；`botRuntimeOf` 修复已删除机器人的类型显示。P0-1 的矩阵全部保持通过（备注的插件开关问题，如负责人在 D9 中确认是缺陷，就在这里修，并翻转对应的 todo 断言）。
  - 回滚点：revert 本工单的提交。

#### P2 统一投递入口（零迁移）

- **工单 P2-1：`dispatchBotMessage` 路由与三个适配器**
  - 阻塞：P1-1、P0-2。
  - 交付的行为：实现 6.1；`messages/actions.ts` 的四个入口改调 `scheduleBotDispatch`；插件关闭时每条消息只查一次应用开关（原来是三次）。P0-2 的矩阵保持通过。
  - 回滚点：revert（两条调度路径不并存，不需要开关）。
- **工单 P2-2：工作状态模块迁到 `src/lib/bots/status*.ts`**
  - 阻塞：P2-1。
  - 交付的行为：路径迁移，原文件保留重导出；`tests/im/webhook-bot-typing.test.ts` 保持通过。
  - 回滚点：revert。

#### P3 统一配置入口（零迁移）

- **工单 P3-1：`/settings/bots` 列表页与新建入口**
  - 阻塞：P1-2。
  - 交付的行为：实现 5.1 的总列表和新建入口，各区块分别受权限与插件开关控制；导航合并；`/settings/webhooks` 和 `/settings/ai`（Agent 页签）改为重定向。
  - 回滚点：revert（重定向随之撤销，旧页面恢复）。
- **工单 P3-2：机器人详情抽屉（按特性分页签）**
  - 阻塞：P3-1。
  - 交付的行为：复用现有表单和面板；授权页签只对 Orca 所有者显示；投递日志只对 webhook 显示。
  - 回滚点：revert。
- **工单 P3-3：引导流程与站内链接更新**
  - 阻塞：P3-1。
  - 交付的行为：更新 `ai-agent-guide.tsx` 的回跳、`me-links.ts`、`chat-view.tsx`、`inline-ai.tsx` 等 50 处字面链接；`tests/mobile/me-links.test.ts` 和 `tests/ai/studio-shared.test.ts` 跟着改。
  - 回滚点：revert。
- **工单 P3-4（可延后）：统一运行参数条**
  - 阻塞：P3-2。
  - 交付的行为：实现 `BotRunOptionsProvider`，聊天页改用一个组件；三种存储不变。
  - 回滚点：revert。

#### P4 主动推送引擎合并（代码层，零迁移）

- **工单 P4-1：`src/lib/bots/push.ts` 引擎与两个 store 适配器**
  - 阻塞：P2-1。
  - 交付的行为：`agent-proactive.ts` 的 `deliverInTx` 和 `hermes-push.ts` 的 `deliver` 改调 `deliverBotPush`；限流口径（个人提醒按会话计数、`reminder` 来源不计入全局限额）、去重窗口和拉机器人进群的逻辑逐条保留。`tests/ai/agent-proactive*.test.ts`、`hermes-push.test.ts`、`schedule-inspection.test.ts` 保持通过。
  - 回滚点：revert。
- **工单 P4-2：详情抽屉里的「主动消息」页签合一**
  - 阻塞：P4-1、P3-2。
  - 交付的行为：builtin 和 hermes 用同一个面板，字段按运行时显示；`/studio`「Agent 与巡检」复用同一套服务。
  - 回滚点：revert。

#### P5（可选，需要负责人拍板 D1 / D7，且先拿到生产数据）

- **工单 P5a：推送表物理合并**
  - 阻塞：P4-1、D7 选 B、生产数据（盘点 Q8）。
  - 交付的行为：迁移 `00NN_bot_push.sql`（只新建表和回填的 `INSERT … SELECT`）以及配套的 `tests/bots/migration-00NN.test.ts`（照 `tests/orca/migration-0037.test.ts` 的等价性写法）。第一个版本写新读旧（双写），第二个版本切换读取，第三个版本用单独的迁移删除旧表。
  - 回滚点：第一、二个版本可以直接回退到上一个镜像（旧表仍完整）。第三个版本（删表）不可逆，只能恢复 `backups/oa-*-before-00NN.db`。
- **工单 P5b：机器人注册表（只有 D1 选 B 时才做）**
  - 阻塞：P1-2、D1 = B。
  - 交付的行为：新建 `Bot { userId @id, kind, ownerUserId?, createdAt }` 作为冗余索引，回填 SQL，并加一致性测试。
  - 回滚点：同 P5a 的第一个版本。

#### P6 下线与收尾

- **工单 P6-1：删除过渡层**
  - 阻塞：P3、P4 合入满一个发布周期。
  - 交付的行为：删除 `visibleBotUserWhere` 转调、旧的 `schedule*` 残留、`/settings/webhooks/page.tsx` 的旧实现（只保留重定向）、`settings/ai` 的 Agent 页签组件；在 `docs/agents/ai-and-messages.md` 记录机器人统一模型。
  - 回滚点：revert。

### 7.5 桌面端与生产升级路径

| 阶段 | `desktop/migrations` | 生产（Docker / NAS） | 桌面一体包 |
|---|---|---|---|
| P0–P4、P6 | 不变；CI 运行 `migration.mjs --check` 保证干净 | 换镜像即可；`migrate.ts` 报「数据库结构已是最新」 | 出新安装包即可 |
| P5a / P5b | 新增一个编号迁移（编号取合入时的下一个，目前是 0038，但简化轮次或其他工作可能先占用）加等价性测试 | 容器启动时 `migrate.ts` 先 `VACUUM INTO` 备份再执行；回滚：上一个镜像可以直接运行（只增不改），要彻底回退就恢复备份文件 | 安装包内置同一套迁移，升级时同样先备份 |

注意：`migrate.ts` 在 `_oa_migrations` 为空且已有业务表时会做「结构基线匹配」（`server/desktop/migrate.ts:73-92`）。第 5 阶段的迁移如果改动已有表，可能影响历史 `db push` 库的基线识别，所以第 5 阶段只新建表，不改已有表。

---

## 8. 保留 / 合并 / 下线清单

| 项 | 结论 | 说明 |
|---|---|---|
| `User.isBot` 影子账号与三张扩展表 | **保留** | 作为统一身份的存储 |
| 三套可见性规则 | **合并入口，保留规则** | 统一由 `access.ts` 调用；规则实现不改 |
| `assertBotOwnership` 的三分支 | **合并** | 改为 `assertBotUsable` |
| 通讯录、搜索、`?to=`、备注、选人里的双份可见条件 | **合并** | 改为 `viewableBotUserWhere` |
| `BotKind` / `botKindOf` | **合并升级** | 迁到 `src/lib/bots/`，修复已删除机器人的判定 |
| 三个 `schedule*` 与重复的消息加载 / 守卫 | **合并** | 改为 `dispatchBotMessage`，下线重复逻辑 |
| Webhook 出站 HTTP、AI 进程内调用、Orca 指令队列 | **按类型保留** | 作为适配器 |
| `sendBotReplyMessage` / `appendMessage` | **保留**（已经统一） | — |
| 工作状态存储 | **合并**到 `bots/status` | AI 的 `ai.status` 暂时保留 |
| 三种运行参数 | **合并接口，按类型保留存储** | P3-4 |
| 内置主动消息与 Hermes 推送的投递逻辑 | **合并** | P4 |
| `AiAgentProactive*` 与 `AiHermesPush*` 表 | **暂时保留**；可选合并（P5a） | 先看生产数据 |
| AI 日报 | **保留为工作台功能** | 不是推送 |
| `/settings/webhooks` 页 | **下线**（永久重定向） | P3 |
| `/settings/ai` 的 Agent 页签 | **下线**（重定向） | 其余页签保留，页面改名为「AI 模型服务」 |
| Orca 节点接入弹窗、`/orca` 工作台、`/studio` | **保留** | 只加链接 |
| 通讯录授权弹窗、单聊模型切换器 | **保留**，详情抽屉复用它们 | — |
| Orca 单聊的会话投影 | **按类型保留**（D5） | — |
| Orca 私密支线、原生群聊、项目群话题 | **按类型（插件特性）保留** | — |
| Orca 模型目录 | **保留**，跟着 Webhook 区块 | — |
| `/api/orca` 的 4 个只被测试调用的 Bot 端点 | 由第二轮简化删除；本方案**不依赖** | — |
| `Conversation.type = BOT` 系统通知 | **不纳入** | Out of Scope |

---

## 9. 工作量估计

口径：一名熟悉本仓库的开发者，「人日」只是粗估区间，用于排期参考，不作为承诺；含写测试，不含等待 `pnpm check` 全量运行的时间（Windows 上约 35 分钟，见 AGENTS.md）。

| 阶段 | 估计 | 主要涉及的文件（新增 / 修改） | 涉及的表 | 涉及的权限点 |
|---|---|---|---|---|
| P0 | 2–3 人日 | 新增 `tests/bots/{privacy-matrix,dispatch-matrix,identity-invariants}.test.ts` 和一个夹具 | 只读 | 全部（只断言） |
| P1 | 3–5 人日 | 新增 `src/lib/bots/{bots-shared,access}.ts`；修改 `ai/shared.ts`、`ai/visibility.ts`、`im/service.ts`、`contacts/page.tsx`、`api/search/route.ts`、`im/messages-nav.ts`、`im/remarks.ts`、`oa/server.ts`、`im/queries.ts`，约 10 个文件 | 无变更 | `webhook:use`、`ai:use`、`settings:ai`、`orca` 开关 |
| P2 | 4–6 人日 | 新增 `src/lib/bots/{dispatch,status,status-shared}.ts`；修改 `messages/actions.ts`、`im/webhook-outbound.ts`、`ai/runtime.ts`、三个 Orca 分发器、`webhook-bot-status*.ts`（改为重导出），约 10 个文件 | 无变更 | 同上 |
| P3 | 6–10 人日 | 新增 `src/app/(app)/settings/bots/{page,actions}.tsx`、`src/components/settings/bots/*`；修改 `settings-nav.tsx`、`settings/webhooks/page.tsx`、`settings/ai/page.tsx`、`ai-agent-guide.tsx`、`me-links.ts` 及约 50 处链接；测试 `webhook-privacy.test.ts` 的页面接线部分、`me-links.test.ts`，约 20–30 个文件 | 无变更 | 同上，加 `settings:orca_catalog`、`orca:admin` |
| P3-4（可延后） | 2–3 人日 | `run-options.tsx`、`webhook-run-config-bar.tsx`、`bot-model-switcher.tsx`、AI 模型切换 | 无变更 | — |
| P4 | 4–6 人日 | 新增 `src/lib/bots/push.ts`；修改 `agent-proactive.ts`、`hermes-push.ts`、`ai-agent-proactive.tsx`、`ai-hermes-push.tsx`、`studio/center.ts` | 只读写现有 7 张表 | `ai:use`、`settings:ai` |
| P5a（可选） | 5–8 人日 | `prisma/schema.prisma`、`desktop/migrations/00NN_*.sql`（还要更新快照）、迁移测试、两个 store 适配器 | 新增 3–4 张，最终删除 7 张 | — |
| P5b（可选） | 4–6 人日 | 同上 | 新增 1 张 | — |
| P6 | 1–2 人日 | 删除过渡层，更新 `docs/agents/` | — | — |
| **合计（P0–P4、P6，不含 P3-4）** | **约 20–32 人日** | | | |
| 加上全部可选项 | 再加约 11–17 人日 | | | |

---

## 10. 风险与测试策略

### 10.1 风险

| # | 风险 | 可能性 / 影响 | 缓解 |
|---|---|---|---|
| R1 | 统一可见条件写错，导致他人的私有机器人（名称、ID、密钥掩码）泄露 | 中 / 高 | 门面只委托、不重写规则；P0 先锁定矩阵；Orca 继续使用品牌类型和 lint 规则；超管作为矩阵里的必测角色 |
| R2 | 统一查询意外引入 Orca 依赖，插件关闭时也访问 Orca 表 | 中 / 中 | 懒加载；加「插件关闭时 Orca 表零查询」的测试 |
| R3 | 投递行为漂移（某个入口多触发或少触发、@所有人 的差异丢失、防循环失效导致机器人互相回复） | 中 / 高 | P0-2 矩阵；适配器声明 `origins`；公共守卫在路由层统一做，各适配器保留原有守卫作为第二道防线 |
| R4 | `after()` 里一个适配器抛错导致其他适配器不执行 | 低 / 中 | 路由层逐个 `try`；测试注入抛错的适配器 |
| R5 | 与第一轮简化（改了 `webhook-outbound.ts`、`ai/shared.ts`、`im/queries.ts`、`orca/im-dm.ts` 等）、第二轮简化（`v5-harness.ts`）、no-prose 冲突 | 高 / 低 | 三者合入后再开工，并复核行号 |
| R6 | 统一配置页打乱用户习惯，或引导流程断链 | 中 / 低 | 永久重定向；改造引导流程回跳；接线测试 |
| R7 | 多实例部署时，AI 的停止生成（进程内 `runs` Map）和工作状态（进程内 Map）不跨实例 | 已有问题 / 低 | 本方案不扩大这个问题，在规格里登记，不在范围内修复（NAS 是单实例，推断） |
| R8 | P5 的迁移在历史 `db push` 库上破坏基线识别 | 低 / 高 | P5 只新建表；照 0037 的写法加等价性测试；依靠 `VACUUM INTO` 备份 |
| R9 | 合并推送引擎时把两条链路的限流口径统一错了（例如 reminder 也计入限额） | 中 / 中 | 逐条保留差异；`agent-proactive*.test.ts` 和 `hermes-push.test.ts` 不动，必须全部通过 |
| R10 | 对外契约被无意改动（Webhook payload、回调 URL、MCP 工具） | 低 / 高 | 对 payload 加快照断言（P0-2）；保持路由文件路径不变 |

### 10.2 测试策略

- **先锁定再改**：P0 只加测试，并且断言的是当前行为。
- **每个阶段的最窄验证命令**（开发时用；全量 `pnpm check` 只在每个阶段最后跑一次）：
  - P1：`tests/bots/privacy-matrix.test.ts tests/webhook/webhook-privacy.test.ts tests/ai/agent-provider-scope.test.ts tests/orca/v5-privacy-matrix.test.ts tests/im/contact-remark.test.ts tests/im/orca-bot-dm.test.ts`，再加 `pnpm lint` 和 `pnpm typecheck`。
  - P2：`tests/bots/dispatch-matrix.test.ts tests/webhook/webhook-flow.test.ts tests/im/webhook-bot-typing.test.ts tests/ai/action-gateway-runtime.test.ts tests/orca/v5-spec-13-native-group-messaging.test.ts tests/orca/v5-spec-15-private-branch.test.ts tests/orca/v5-phase3-*.test.ts`。
  - P3：`tests/bots/privacy-matrix.test.ts tests/webhook/webhook-privacy.test.ts tests/mobile/me-links.test.ts tests/ai/studio-shared.test.ts`，再加 verify-oa 浏览器端到端验证（桌面加 390×844 手机视口）。
  - P4：`tests/ai/agent-proactive.test.ts tests/ai/agent-proactive-schedule.test.ts tests/ai/hermes-push.test.ts tests/ai/schedule-inspection.test.ts tests/ai/studio-center.test.ts`。
  - P5：新的迁移等价性测试，加上 `node scripts/desktop/migration.mjs --check`，再加 `tests/desktop/*`。
- **隐私矩阵覆盖的维度**：3 种类型 × 角色（所有者、他人、超管、`settings:ai`、USE、MANAGE、已收回、已停用账号）× 插件开 / 关 × 读取面（通讯录、搜索、`?to=`、备注、IM 选人、单聊、拉群、群成员、设置页 DTO、实时事件接收人）。
- **端到端**（verify-oa 技能，隔离实例）：每种机器人「新建 → 单聊收发 → 进群触发 → 停用 → 删除」，AI 用本地 SSE mock（AGENTS.md 有写法），Webhook 用本地接收端，Orca 用 `tests/orca/v3-fixture.ts` 的合成桥接数据，或者只验证插件关闭时的零侵入。
- **相关测试面**：共有 272 个测试文件，其中引用 Webhook 机器人的 6 个、引用 AI Agent 的 22 个、引用 Orca Bot 的 75 个（命令：`grep -rl "<pattern>" tests --include=*.ts | wc -l`）。

---

## 11. 待负责人拍板的取舍

每项都给出选项和推荐，由负责人决定。

| # | 问题 | 选项 | 推荐 | 依据 |
|---|---|---|---|---|
| D1 | 统一身份是否新建「机器人注册表」 | A 不建，`User.isBot` + 扩展表就是统一身份，统一只发生在代码门面里；B 加冗余的 `Bot` 注册表（P5b）；C 三张扩展表物理合成一张（JSON 存配置） | **A** | 三张扩展表已经和 User 一对一；注册表会冗余一份必须同步的所有者信息（Orca 的所有者由桥接回填）；C 会推翻 Orca 25 轮 QA 依赖的表结构，桌面迁移和回滚成本最高；统一的收益在策略和管道，不在存储 |
| D2 | 统一配置页放在哪里 | A 新的「设置 → 我的机器人」`/settings/bots`，`/settings/ai` 改名「AI 模型服务」；B 并进 `/settings/ai`，改名「机器人与 AI」；C 保持三页，只加互相跳转的链接 | **A** | 机器人（身份）和模型服务（基础设施）是两层东西；B 会让没有 `ai:use` 的 Webhook 用户进入 AI 页；C 不算合并 |
| D3 | 权限点是否合并 | A 保持 `webhook:use` / `ai:use` / `settings:ai` / `orca:*` 不变；B 新增 `bot:use` 取代 `webhook:use` 和 `ai:use` | **A** | 旧版角色兼容（`permissions.ts:296-298`）和已有角色数据都依赖现有键；两种能力本来就是独立开关 |
| D4 | Webhook / AI 机器人在群里对其他成员的可见性，是否向 Orca 的私密模型看齐 | A 保持现状（对全群可见，回复公开）；B 全部改成只对能 view 的人可见（需要引入私密支线） | **A** | 三条隐私规则管的是配置、密钥和使用权，并不要求群内隐身；B 会让现有的群机器人用法失效，工作量也很大 |
| D5 | Orca 单聊的消息模型 | A 保持会话投影（`OrcaSessionEntry` + 话题）；B 把条目镜像成 `Message` 行 | **A** | Orca 的「Bot Home + 多话题」和 IM 线性消息流在结构上不同；镜像会复制正文，还会让脱敏和 ACL 面翻倍 |
| D6 | 发送入口是否统一触发（文件 / 分享消息也触发 AI 与 Orca） | A P2 保持当前矩阵，之后单独决定；B P2 直接统一成「所有用户消息按类型和特性一致触发」 | **A** | 统一管道的重构和行为变化分开，便于回滚和归因；AI 处理文件需要多模态，属于新能力 |
| D7 | 两条主动推送链路的去留 | A 只合并代码引擎，保留两套表（P4）；B 再合表（P5a）；C 下线其中一条（例如 Hermes 推送改走内置主动消息，或者取消 Hermes 推送） | **A**，看到生产数据后再决定 B | 盘点没有生产数据（`REPORT.md` 的 Q7、Q8）；A 已经消除重复的逻辑；C 会破坏 Hermes 侧的定时任务契约 |
| D8 | AI 日报是否纳入机器人主动推送 | A 保持为工作台的按需功能；B 改成 Agent 每天定时推到私聊（复用推送引擎） | **A** | 它现在不是推送（`/api/ai/daily-report` 按需流式返回）；B 是新功能，不属于合并 |
| D9 | 联系人备注的 Orca 目标在插件关闭时仍可写（`remarks.ts:64` 没有插件条件）：算缺陷，还是有意为之 | A 视为缺陷，在 P1-2 修复，补上插件条件；B 保持 | **A**（先在 P0 用测试确认现状） | 规则 ④ 要求插件关闭时零侵入；这个判断本身是推断，需要测试确认 |
| D10 | 旧 URL 和 API 的兼容期 | A `/settings/webhooks`、`/settings/ai` 永久重定向，对外 API 全部原样保留，不新增 `/api/bots/*`；B 重定向只保留一个发布周期 | **A** | 重定向成本极低；外部 Webhook 系统和 Hermes 配对脚本里写死了路径 |
| D11 | Webhook 机器人是否允许像 Orca 那样显式授权给他人使用 | A 不允许（继续严格私有）；B 允许 USE 级授权 | **A** | 2026-11-29 的决定是严格私有，B 等于放宽规则 ①，需要单独立项 |
| D12 | Hermes 在模型里作为独立类型，还是 AI 的子类型 | A 作为 `ai` 的运行时 `hermes`（徽标不变）；B 独立成 `hermes` 类型 | **A** | 存储和权限完全相同（都是 `AiAgent` + `AiProvider`），差异只在运行时与推送通道 |

---

## 12. 未验证的假设

| # | 假设 | 现状 | 如何验证 |
|---|---|---|---|
| A1 | 生产库里三类机器人、两条推送链路都有在用的数据，量级未知 | 盘点没有生产数据（`REPORT.md` 第 3 节、Q8） | 在 NAS 上运行 `scripts/prod/prod-collect.sh`（只读），重点看 `WebhookConnector`、`AiAgent`、`OrcaBot`、`AiAgentProactive*`、`AiHermesPush*` 的行数和最近写入时间 |
| A2 | 有外部系统依赖 `/api/im/webhooks/<id>/reply|typing` 和出站 payload 格式 | 代码层面是公开契约；没有调用方清单 | 看生产上 `WebhookDeliveryLog` 的 INBOUND 记录 |
| A3 | 有 Hermes 部署在调用 `/api/ai/mcp` 的推送工具 | 不知道 | 看生产上 `AiHermesPushLog` 和 `AiMcpCredential.lastUsedAt` |
| A4 | 已删除 AI Agent 的历史单聊在界面上被显示成 Webhook 样式 | 从代码推断（`ai/shared.ts:84-88` + `im/queries.ts:63`） | P0-3 测试，或者 verify-oa 截图 |
| A5 | 插件关闭时 Orca 虚拟用户仍可作为联系人备注目标 | 从代码推断（`im/remarks.ts:64`、`ownership.ts:202-204`） | P0-1 测试 |
| A6 | 生产是单实例（NAS），进程内的 AI 停止生成表和工作状态表不构成问题 | 从部署文档推断 | 看 `deploy/docker-compose.yml` 与实际部署 |
| A7 | Prisma 客户端（旧版本代码）能容忍库里多出来的可空列和新表，所以只增不改的迁移支持直接回退镜像 | 推断；仓库现有做法（0023–0037 都是增量迁移）与之一致 | P5 开工时在隔离库上演练「新库 + 旧镜像」 |
| A8 | 第一轮和第二轮简化合入后，本规格引用的函数和路径仍然存在 | 第一轮改动了 `webhook-outbound.ts`、`ai/shared.ts`、`agent-proactive-shared.ts`、`orca/im-dm.ts`、`im/queries.ts`（删了 `TRIGGER_MODES`、`isOrcaConversationAllowed` 等导出，见 `git diff e561ba7 mimoxh/oa-simplify-r1`），本规格的设计不依赖被删的导出 | 开工前在新的 develop 上复核行号 |
| A9 | 工作量区间的前提是开发者熟悉 Orca 的 ACL 体系 | 估计 | — |
| A10 | `mobile/` 和 `desktop/` 的壳代码不直接链接 `/settings/webhooks` 或 `/settings/ai` | 已检索，没有命中；壳代码可能通过 WebView 打开站内菜单 | P3 端到端验证时在手机视口点一遍 |

---

## 13. User Stories

1. 作为普通成员，我想在一个「我的机器人」页里看到自己所有的 Webhook 机器人、私有 AI 助手和 Orca Bot，不用在三个设置页之间来回切换。
2. 作为普通成员，我新建机器人时想先选类型，再填对应的表单；只有自己的个人模型服务可选（规则 ②）。
3. 作为 AI 管理员（`settings:ai`），我想在同一个页面里管理共享 Agent，并且只有我能选系统级模型服务。
4. 作为 Webhook 机器人的创建者，我希望超管和其他人都看不到我的机器人、URL 和 Token（规则 ①），统一页面上也不出现授权入口。
5. 作为 Orca Bot 的所有者，我想在机器人详情里授权、收回授权、切换模型，被授权人和其他人看到的范围不变（规则 ③）。
6. 作为管理员，在 Orca 插件关闭时，我希望统一页面、通讯录、搜索和投递链路里看不到任何 Orca 的痕迹，也不产生任何 Orca 查询（规则 ④）。
7. 作为群成员，我在群里 @ 一个 Webhook 机器人或 AI 助手时，触发规则与现在完全一致。
8. 作为开发者，新增一个读取面（例如新的选人器）时只调用一个 `viewableBotUserWhere`，不需要分别处理三种机器人。
9. 作为开发者，以后新增一种机器人类型时，只需要实现一个投递适配器和一组能力声明。
10. 作为运维，升级到合并后的版本时不需要手动迁移数据；如果需要回退，直接换回上一个镜像即可（P0–P4）。
11. 作为配置了主动消息的用户，内置助手和 Hermes 助手的「主动消息」设置在同一个位置，限流与去重行为不变。
12. 作为旧链接的使用者，打开 `/settings/webhooks` 或 `/settings/ai` 时会自动跳到新位置。

## 14. Implementation Decisions

1. 统一身份 = `User(isBot)` + 一个扩展；机器人 ID = `User.id`；第 0 到第 4 阶段不新增表（D1 = A）。
2. 新模块 `src/lib/bots/`：`bots-shared.ts`（客户端安全）、`access.ts`、`dispatch.ts`、`status*.ts`、`push.ts`（都在 server-only 侧，遵守 `oa/client-boundary` 和 `oa/server-only-marker`）。
3. 访问策略只委托给现有实现，规则代码不搬家；Orca 分支继续通过 `ownership.ts` 签发 `VisibleBotIds`。
4. 报错文案逐字保留，测试依赖它们，也避免通过报错文案探测机器人是否存在。
5. 投递路由按 `origin` 声明照搬当前矩阵；行为变化另行决定（D6）。
6. 推送引擎第 4 阶段只合并代码；表的合并另行决定（D7）。
7. 配置页：`/settings/bots` + `/settings/ai`（AI 模型服务），旧 URL 永久重定向（D2、D10）。
8. 权限点不变（D3）。
9. 对外契约（3.8）不变；规格不依赖第二轮简化要删的端点。
10. 文档写在 `docs/agents/`（no-prose 合入后的约定）。

## 15. Testing Decisions

- 好的测试只断言外部行为：哪些人在哪些读取面能看到什么、哪个入口触发了哪个类型、写了哪些行；不断言内部调用顺序。
- 先写特征化测试（P0），再重构（P1–P4）。
- 需要测试的模块：`src/lib/bots/access.ts`（隐私矩阵）、`src/lib/bots/dispatch.ts`（投递矩阵、错误隔离、插件零侵入）、`src/lib/bots/push.ts`（限流、去重、拉进群）、`/settings/bots`（接线与 DTO 不泄露）、P5 的迁移（等价性）。
- 可参照的现有写法：`tests/webhook/webhook-privacy.test.ts`（页面接线与 Server Action 权限）、`tests/orca/v5-privacy-matrix.test.ts`（角色矩阵）、`tests/base/wave1-5-seam.test.ts`（只 stub `@/lib/auth/dal`，直接驱动真实路由）、`tests/orca/migration-0037.test.ts`（迁移等价性）。测试中的等待用 `tests/wait.ts`，不要用固定毫秒数（lint 规则 `oa/no-fixed-sleep`）。

## 16. Out of Scope

- `Conversation.type = BOT` 的系统通知会话（`src/lib/im/bots.ts`，审批助手、项目助手、文档助手、系统通知）：它们不是 `isBot` 用户，只是单向的通知通道，与这三类可对话的机器人不同。
- Orca 研发协同本身（任务运行、派发、PR、会话转任务、`/orca` 工作台）：只受影响于「Bot 配置入口加链接」。
- AI 动作网关、信任策略、`/studio` 的治理功能：不变。
- 多实例下 AI 停止生成和工作状态跨实例的问题（R7）：只登记。
- Webhook 出站 payload 里带发送人邮箱等字段的隐私评估：不在合并范围内，另行评估。
- 第二轮简化的端点删除工作本身。

## 17. Further Notes

- 盘点报告 D4（三套机器人）、D5（三条定时推送链路）、Q7 的结论在本规格里的对应关系：Q7 的选项 C（合并机器人体系）对应 P0–P4；选项 B（合并推送链路）对应 P4 的代码合并加可选的 P5a；其中「AI 日报」经代码核实不是推送链路（3.6）。
- 第二轮简化完成后，`tests/orca/v5-harness.ts` 会改成走 Server Action 和服务层。P0 的新测试应该基于改造后的夹具来写。
- 本规格只写在 `.scratch/bot-unification/`，没有发布任何工单文件；第 7.4 节的工单草案是给负责人审阅用的。

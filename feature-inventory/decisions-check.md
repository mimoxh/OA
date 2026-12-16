# 既有决定核对（oa-decisions 逐条对照代码与提交）

来源：主力机转来的 `memory/oa-decisions.md` 全文（存于 `~/.orca/bots/mimo-mac/evidence/oa-feature-inventory/oa-decisions-from-desktop.md`）。按规格只当待验证的声明。基线 `7552f19`。
仓库内搜索 `memory/oa-decisions.md`、`oa-decisions`：无此文件。文中引用的 `memory/oa-hermes.md`、`memory/oa-feature-releases.md`、`memory/oa-ai-studio.md`、`memory/oa-ai-studio-workspace-plan.md`、`memory/oa-ai-artifacts/NAS-HERMES-SETUP.md`：本机无此文件，仓库里也没有。

状态：**证实**（代码/提交与声明一致）、**部分证实**、**不符**（代码与声明矛盾或已过时）、**无法验证**（需要生产机、其他机器或流程记录）。

| 日期 | 声明（摘要） | 状态 | 证据 |
|---|---|---|---|
| 12-14 | v5 三期（私密支线编号、伴生会话迁移 0037、Bot 随拉入人退群、Bot 主动消息回写支线）合入 develop/master `b74c03b` | 证实 | `b74c03b feat(orca): v5 Phase 3 write back bot-initiated follow-ups in private branches` 是基线祖先；`desktop/migrations/0037_orca_group_branch_companions.sql` 存在；`oa-orca-v5-p1`、`oa-orca-v5-p2` 都已包含在基线中（`git merge-base --is-ancestor`）。镜像 digest 与「未部署 NAS」无法验证。 |
| 12-14 | 镜像构建前需先 `pnpm prisma generate`（Docker 上下文带本地 `src/generated/prisma`） | 证实 | `Dockerfile` 在 builder 阶段 `COPY . .`；`src/generated/` 不在 git 里，本地生成后进入上下文。 |
| 12-14 | #99 之后开发 Worker 一律派 Win2 的 Claude | 无法验证 | 流程约定，不在代码里（本任务即是从 Win2/Win3 转到 Mac）。 |
| 12-11 | Orca Bot 严格个人私有：仅添加人（或其显式授权者）可见可用，超管也不可见 | 证实 | `src/lib/orca/ownership.ts` 文件头：「orca:admin / 超管不再有他人资产可见性，唯一例外是 Bot 授权（OrcaBotGrant）与既有项目共享成员投影」；`OrcaBotGrant` 模型与 `/api/orca/bots/[id]/grants`。 |
| 12-11 | 删除 `/orca`「Bot 会话」页签，融进 `/messages`；Orca 群组融合为原生群聊 | 证实 | `src/lib/orca/v3/ui-shared.ts:4` `ORCA_TABS` 只有「总览 / 项目」；`orcaBotChatHref` 指向 `/messages?orcaBot=`；旧 `tab=bots/sessions/runs/hosts` 只做重定向（`LEGACY_TAB_MAP`）。`OrcaNativeGroup*` 模型与 `src/lib/orca/native-groups.ts`。**注意：`AGENTS.md` 仍写 `?tab=overview|projects|bots|runs|sessions|hosts`，文档已过时。** |
| 12-11 | PMS：仅项目管理者可安排负责人；协作者由任务负责人与项目负责人/管理者安排；Bot 设为负责人或协作人自动接手 | 证实 | `src/lib/pms/access.ts:54 canAssignTaskAssignee`；`src/lib/pms/service.ts:257,371` 两处校验与报错「仅项目管理者可安排任务负责人」；`src/lib/orca/task-takeover.ts`（role: assignee \| collaborator 自动派单）。 |
| 12-11 | `plugin:orca` 默认关闭零侵入、`/orca` 三页签（总览/Bot 会话/项目）、AI 用量抽屉、`0023..0029` 纯增量迁移、Bridge `3.5.4` 单文件零依赖 | 部分证实 | 默认关闭：`src/lib/permissions.ts` `PLUGIN_MODULES` `defaultEnabled: false`；0023–0029 无 DROP/RENAME/DELETE；Bridge `scripts/orca/oa-orca-bridge.mjs` 只 import `node:*`。**已过时**：三页签已在 12-11 的后一条决定里改成两页签；Bridge 现为 `3.6.0`（`c996292` 提交信息里是 3.5.4）。终审结论、测试数 2,012、安装包与镜像 digest 无法验证。 |
| 12-10 | OA 不管理 Orca 主机/连接与运行派发明细（移除两个页签），保留 AI 用量 | 证实 | `LEGACY_TAB_MAP` 把 `runs`、`hosts` 重定向到 overview；`src/components/orca/usage/` 与 `/api/orca/usage` 保留。 |
| 12-09 | 多机融合：Bot 按部署机器归属；带 Git 仓库跨环境合并为同一项目，无 Git 目录允许重复 | 部分证实 | `src/lib/orca/v3/canonical-remote.ts`、`project-identity.ts`、`projects.ts`（按规范化远端合并）存在；逐条语义未做运行验证。 |
| 12-09 | `/orca` 仅 `orca:admin` 可见；绑定项目的研发信息对项目成员可见；需求→规划→派发→PR→合并闭环 | 部分证实 | `src/lib/orca/guard.ts:57` 检查 `orca:admin`；`orca:view` 描述为「本人有权访问且已绑定 Orca 的开发项目」。闭环各环节有端点（plan / dispatch / pr / qa-review / recover），合并与清理 Worktree 在 Orca 侧，OA 内无法验证。 |
| 12-09 | Hermes 接入细则见 `memory/oa-hermes.md` | 无法验证 | 本机无此文件。代码侧：`src/lib/ai/hermes*.ts`、`/api/ai/hermes/pair/*`、`/api/ai/mcp`、`AiHermesPush*` 模型存在。 |
| 12-08 | 已合入功能 #64 模型能力、#70 多格式云文档、#72–#74 渲染/语音/Webhook、#75 右键菜单、#76 内置浏览器、#77 多维表格与统一任务、#79–#81 附件、#82/#84 设计系统 | 证实（存在性） | 对应代码分别在 `src/lib/ai/model-capabilities.ts`、`src/lib/docs/upload*.ts`、`src/components/im/content-render.tsx` + `voice-input-button.tsx` + `src/lib/im/webhook-*`、`src/components/ui/context-menu.tsx`、`src/components/browser/`、`src/lib/base/`、`TaskAttachment`/`DocumentAttachment`、`docs/OA_DESIGN_SYSTEM.md` + `tests/ui/obsidian-design-system.test.ts`。`memory/oa-feature-releases.md` 本机无此文件。 |
| 12-08 | 设计：曜石冷银、全站无衬线（不用衬线）、取消长按充能确认、Astryx 机制写入设计文档 | 证实 | `docs/OA_DESIGN_SYSTEM.md:129`「严禁…使用衬线字体」，`src/` 的 css/tsx 中无 serif/Georgia/SimSun；`:112`「单击触发，严禁任何长按充能交互」；Astryx 写在设计文档与 `AGENTS.md`（且 `:5` 明确禁止引入 `@astryxdesign/*` 运行时包）。 |
| 12-06 | 「应用即多维表格模板」：先补齐引擎（双向关联/汇总、人员列、自动编号、智能文档链接、版本化交付物、行级权限、模板壳），再以模板承载 PMS 与后续业务应用 | 部分证实 | 引擎能力都在：`src/lib/base/core/fields.ts`（relation/rollup/lookup/person/autonumber）、`doc-link.ts`、`deliverables.ts`、`types.ts:203,281` 行级权限。**但只有 PMS 迁到了模板**：`src/lib/base/core/builtin-apps.ts` 的 `BUILTIN_APP_TEMPLATES` 只有 `pms`；CRM/ERP/财务/WMS/TMS 仍是独立页面与独立表（约 15,357 行），方向只完成了一半。 |
| 12-06 | #66 四期收官（57/59 项动作网关、Cmd/Ctrl+J 侧栏、/studio、L1–L3） | 部分证实 | 动作目录实测 57 项 = 56 个业务动作 + `propose_action_plan`（`AI_ACTION_DEFS.length`，按域 im 8 / docs 16 / calendar 5 / oa 7 / pms 9 / crm 9 / org 2 / plan 1）；「59」与代码不符或指另一种计数。侧栏、/studio、L1–L3 网关存在。 |
| 12-05 | 只有 `settings:ai` 可用系统级模型服务/Hermes 建 Agent，成员只能用个人服务（#71） | 证实 | `src/lib/ai/admin.ts:189 canBindAgentProvider`（SYSTEM 需 `canManageSharedAi`，PERSONAL 需本人创建）；`tests/ai/agent-provider-scope.test.ts`。 |
| 12-05 | AI 助手可主动发消息与定时推送，定时任务可由 AI 自主创建（#65） | 证实 | `src/lib/ai/agent-proactive-tools.ts`（`schedule_im_reminder` 工具建个人定时任务）、`agent-proactive-scheduler.ts`。 |
| 12-05 | 长期目标「以 AI 为基底的智能协作空间」（#66，规划见 `oa-ai-studio-workspace-plan.md`） | 无法验证 | 规划文件本机无此文件；代码侧 AI Studio / 动作网关存在。 |
| 12-03 | Orca 模型目录按需同步，配置在 `C:\Users\16617\.orca\oa-catalog-sync.env` | 部分证实 | 代码侧：`/api/im/webhooks/orca-catalog/sync`、`sync-script`、`scripts/orca/sync-catalog.mjs`、`docs/orca-catalog-sync.md`。Windows 本地配置文件无法在本机验证。 |
| 11-29 | Webhook 机器人严格个人私有（超管也不可见他人机器人与密钥）；模型目录折叠进按钮；三期推进 | 证实 | `src/lib/im/webhook-admin.ts:68`「严格按 createdById 隔离，超管同样隔离」；`tests/webhook/webhook-privacy.test.ts`；`webhook:use` 描述含「Orca 模型目录按钮」、`settings:orca_catalog` 管理同步密钥；角色权限与应用管理（第二期）已实现。 |
| 11-29 | NAS 部署目录 `/vol4/1000/docker/oa`、数据卷 `nas-data/{db,attachments,uploads,mobile}`、端口 3001、主备镜像仓 | 部分证实 | `deploy/docker-compose.yml` 的默认卷路径正是 `./nas-data/{db,attachments,uploads,mobile}`，主备镜像由 `deploy/update-oa.sh` 的 `OA_IMAGE_PRIMARY`/`OA_IMAGE_FALLBACK` 实现。**与仓库文档不一致**：`docs/NAS_DEPLOY.md` 全部示例用 `/vol1/...`，宿主端口默认 `OA_HOST_PORT:-3000`；`/vol4` 与 3001 是实例级配置，仓库里没有，无法验证。 |
| 11-29 | 不用 Forgejo Actions，本机构建 `linux/amd64` 推 Forgejo + GHCR；NAS 择优拉取；去掉 `.nas` 后缀 | 证实 | `scripts/docker/build-and-push.mjs:3,184`；`deploy/update-oa.sh:5,49-50`；`7dc8c08 chore(deploy): 去掉 .nas 后缀`。仓库里只有 `.github/workflows/check.yml`（GitHub 上跑 `pnpm check`，不构建镜像）。 |
| 11-27 | 手机保活：自建长连接前台服务 + IMPORTANCE_MIN 静默渠道 + 关闭引导；暂不接第三方/厂商推送 | 证实（附发现） | `mobile/android/.../Notifier.java:93 IMPORTANCE_MIN`；引导页 `/me/notifications/guide`。**发现**：`src/lib/push/drivers/jpush.ts`、`getui.ts` 是「预留，未实现」的桩，只打印警告；与决定一致但属于死代码，原型 P1 已删除（`docs/mobile/M2-device-checklist.md:67` 仍建议启用 `PUSH_DRIVERS=realtime,jpush`，文档需同步）。 |

## 小结

- 共 23 条：证实 13 条、部分证实 7 条、无法验证 3 条（12-11 的插件条与 12-06 的动作网关条既有证实部分也有过时部分，计入部分证实）。
- 和代码不符 / 已过时的地方：`/orca` 页签数（三 → 二）、Bridge 版本（3.5.4 → 3.6.0）、动作数「59」、`AGENTS.md` 里的 `/orca` tab 列表、`docs/NAS_DEPLOY.md` 的 `/vol1` 与实际 `/vol4`、`M2-device-checklist.md` 里对 jpush 驱动的建议。
- 对简化方案影响最大的一条：「应用即多维表格模板」只完成了 PMS；CRM/ERP/财务/WMS/TMS 仍是旧式独立实现。它们是继续迁到 Base 模板、保持现状，还是下架，是本次最大的产品决策（见报告「待负责人拍板」）。

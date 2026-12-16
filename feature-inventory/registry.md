# OA 功能登记表

> 由 `feature-inventory/scripts/run-all.sh` 生成，基线 `7552f19838dc2bcf2338199b672dfe9b5584c317`。数字均为静态测量；**使用证据一栏全部为「无数据」**：本机拿不到生产库与日志，采集脚本见 `feature-inventory/scripts/prod/prod-collect.sh`。
>
> 列说明：LOC=非空行（代码文件，含 css/sql/rs 等）；页/API/SA=页面路由数/API 端点数/Server Action 导出数；表=拥有的 Prisma 模型数；入度=其他功能 import 本功能文件的边数；测试=直接 import 本功能的测试文件数（括号内为按主归属计的测试行数）；提交/修复=触及该功能的提交数/其中 fix 类提交数（全部历史 256 个提交，统计到基线）；最近=最后修改日期。

合计（不含 tests/other）：50 个功能，204047 行，86 个页面，122 个 API，280 个 Server Action，134 张表。

| 功能 | 大类 | 职责 | 入口(页面路由) | LOC | 页/API/SA | 表 | 入度 | 依赖于 | 被依赖 | 测试 | 提交/修复/近7天 | 最近 | 使用证据 | 重叠 | 候选动作 | 置信度 |
|---|---|---|---|---:|---|---:|---:|---|---|---|---|---|---|---|---|---|
| **应用外壳与导航** `shell` | 平台 | 左侧导航栏、模块导航、命令面板(Cmd+K)、分屏、全局布局 | /, /forbidden | 2187 | 2/0/0 | 0 | 22 | org-admin(8), browser(7), ai-studio(6) …(+9) | docs(3), auth(3), workbench(2) …(+14) | 4 (46) | 35/6/4 | 2026-12-11 | 无数据 |  | 保留 | 高 |
| **公共基础库与 UI 组件** `common` | 平台 | UI 组件库、格式化、Markdown 渲染、编号序列、通用工具 | — | 4917 | 0/0/0 | 2 | 1819 | mobile(7), oa-approvals(2), ai-core(1) …(+5) | orca(232), crm(145), erp(115) …(+44) | 163 (0) | 51/15/20 | 2026-12-15 | 无数据 |  | 保留（清理死导出） | 高 |
| **登录、会话与首次安装** `auth` | 平台 | 登录、会话 Cookie、首次初始化向导、路由守卫(proxy) | /login, /setup | 1153 | 2/0/3 | 0 | 261 | org-admin(4), mobile(3), shell(3) …(+7) | orca(24), erp(22), docs(17) …(+42) | 78 (1519) | 22/1/5 | 2026-12-15 | 无数据 |  | 保留 | 高 |
| **组织与权限后台** `org-admin` | 平台 | 成员、部门、角色权限点与数据范围、操作审计 | /settings, /settings/audit, /settings/departments …(+2) | 2914 | 5/0/15 | 5 | 59 | auth(15), oa-approvals(4), app-switches(2) …(+5) | shell(8), pms-tasks(5), docs(4) …(+23) | 15 (114) | 28/7/12 | 2026-12-14 | 无数据 |  | 保留 | 高 |
| **应用启停管理** `app-switches` | 平台 | 全局启用/停用各业务应用（运行时开关 AppSetting）与停用提示页 | /app-disabled, /settings/apps | 201 | 2/0/0 | 1 | 17 | auth(4), org-admin(4), shell(1) | base(3), orca(2), org-admin(2) …(+9) | 51 (0) | 7/1/4 | 2026-12-15 | 无数据 |  | 保留（作为第一阶段「隐藏」的工具；先补 CRM 页面的开关缺口） | 高 |
| **个人资料与「我的」** `profile` | 平台 | 个人资料设置、手机端「我的」页与通知偏好 | /me, /me/notifications, /me/notifications/guide …(+1) | 747 | 4/0/0 | 0 | 0 | auth(4), mobile(4), org-admin(3) …(+3) |  | 2 (24) | 10/2/0 | 2026-12-02 | 无数据 |  | 保留 | 高 |
| **工作台** `workbench` | 平台 | /work 首页：应用磁贴、待办卡片、固定到导航栏 | /work | 907 | 1/0/3 | 0 | 3 | auth(4), ai-daily-report(4), oa-approvals(3) …(+9) | pms(2), shell(1) | 0 (0) | 23/4/5 | 2026-12-12 | 无数据 | 与 /oa 工作台页（oa-home）都做待办汇总 | 保留 | 高 |
| **收件箱与站内通知** `inbox` | 平台 | 站内通知列表、未读计数、通知派发 | /inbox | 547 | 1/1/4 | 1 | 57 | im(3), mobile(2), auth(2) …(+3) | orca(18), ai-actions(6), ai-core(4) …(+17) | 2 (0) | 5/0/0 | 2026-12-05 | 无数据 |  | 保留 | 高 |
| **移动推送** `push` | 平台 | 个推/极光/实时通道推送、错过消息补推 | — | 463 | 0/1/0 | 0 | 5 | realtime(3), im(2), auth(1) …(+2) | realtime(3), im(1), ai-core(1) | 4 (231) | 6/0/4 | 2026-12-15 | 无数据 |  | 保留（删除未实现的推送驱动桩） | 高 |
| **全局搜索** `search` | 平台 | Cmd+K 全局搜索接口（文档/任务/交付物/人/会话） | — | 371 | 0/1/0 | 0 | 0 | auth(2), ai-core(2), orca(2) …(+10) |  | 7 (0) | 16/1/4 | 2026-12-14 | 无数据 |  | 保留 | 高 |
| **实时事件通道** `realtime` | 平台 | ws 实时服务(:1235)、事件发布、前端订阅 | — | 1094 | 0/1/0 | 0 | 74 | auth(4), im(3), push(3) …(+6) | orca(26), ai-actions(7), im(6) …(+16) | 5 (0) | 14/0/3 | 2026-12-15 | 无数据 |  | 保留 | 高 |
| **附件存储** `storage` | 平台 | 本地 / S3 附件存储抽象 | — | 256 | 0/0/0 | 0 | 5 |  | im(3), orca(1), pms-tasks(1) | 3 (0) | 4/0/1 | 2026-12-15 | 无数据 |  | 保留 | 高 |
| **通讯录** `contacts` | 协作 | 组织通讯录、拼音索引、联系人备注 | /contacts | 982 | 1/0/0 | 1 | 7 | im(8), ai-core(4), orca(3) …(+5) | im(6), search(1) | 3 (146) | 12/2/1 | 2026-12-12 | 无数据 | 与 org-admin 的成员列表都展示组织成员 | 保留 | 中 |
| **即时消息** `im` | 协作 | 单聊/群聊、消息、回执、线程、文件、引用卡片 | /messages, /messages/[id] | 9894 | 2/11/24 | 5 | 113 | orca(32), ai-core(18), auth(16) …(+24) | ai-actions(14), ai-studio(10), orca(10) …(+22) | 48 (2671) | 57/9/16 | 2026-12-15 | 无数据 | IM 里同时有三套机器人：Webhook 机器人、内置 AI Agent、Orca Bot | 保留（核心） | 高 |
| **音视频通话** `im-calls` | 协作 | IM 内 1:1/群音视频通话（RTC provider） | — | 1690 | 0/4/0 | 1 | 7 | im(7), auth(4), realtime(4) …(+3) | shell(2), oa-calendar(2), realtime(1) …(+2) | 1 (0) | 8/2/3 | 2026-12-15 | 无数据 |  | 待使用数据（候选：隐藏） | 低 |
| **业务群（单据建群）** `im-biz` | 协作 | 从 CRM/ERP/PMS 等单据一键建业务群 | — | 387 | 0/0/0 | 0 | 18 | im(6), auth(2), org-admin(1) …(+2) | im(8), crm(4), pms(2) …(+3) | 0 (0) | 5/0/1 | 2026-12-15 | 无数据 |  | 保留 | 中 |
| **消息转任务与任务卡片** `im-task-cards` | 协作 | 从消息建任务、任务卡片、卡片上改状态 | — | 1104 | 0/0/7 | 0 | 18 | pms-tasks(12), im(8), orca(7) …(+8) | pms-tasks(7), im(6), orca(4) …(+1) | 6 (154) | 14/6/12 | 2026-12-14 | 无数据 |  | 保留 | 高 |
| **个人 Webhook 机器人** `webhook-bots` | 协作 | 个人私有 Webhook 机器人（入站/出站、投递日志、运行参数） | /settings/webhooks | 3335 | 1/2/11 | 3 | 43 | orca-catalog(16), im(6), realtime(4) …(+4) | im(16), orca(6), ai-core(4) …(+10) | 17 (1716) | 21/5/5 | 2026-12-15 | 无数据 | 与 ai-core（Agent 机器人）和 orca（Orca Bot）同为 IM 机器人 | 保留（产品待定：是否与 AI Agent 合并） | 低 |
| **Orca 模型目录同步** `orca-catalog` | 协作 | Orca 模型目录快照、同步密钥、自定义模型 | — | 3145 | 0/3/0 | 3 | 18 | webhook-bots(4), auth(2), org-admin(1) …(+1) | webhook-bots(16), orca(2) | 6 (862) | 9/2/4 | 2026-12-15 | 无数据 |  | 保留（随 Webhook 机器人走） | 中 |
| **审批与流程设计** `oa-approvals` | OA | 发起/处理审批、审批流设计器、审批钩子（联动 ERP 等） | /oa/approvals, /oa/approvals/[id], /oa/approvals/new …(+3) | 3416 | 6/0/8 | 3 | 73 | auth(9), mobile(4), inbox(4) …(+7) | im(7), ai-core(7), oa-announcements(6) …(+21) | 8 (0) | 15/1/1 | 2026-12-08 | 无数据 |  | 保留（核心） | 高 |
| **公告通知** `oa-announcements` | OA | 发布/置顶公告、已读回执 | /oa/announcements, /oa/announcements/[id] | 719 | 2/0/3 | 2 | 1 | oa-approvals(6), auth(2), inbox(2) …(+1) | ai-actions(1) | 0 (0) | 6/0/0 | 2026-12-05 | 无数据 |  | 保留 | 中 |
| **日程会议** `oa-calendar` | OA | 个人/会议日程、参会人 | /oa/calendar | 2286 | 1/0/3 | 2 | 2 | oa-approvals(6), mobile(2), im-calls(2) …(+5) | ai-actions(2) | 1 (0) | 8/2/0 | 2026-12-05 | 无数据 |  | 保留 | 中 |
| **OA 工作台页** `oa-home` | OA | /oa 模块首页（待办审批、公告、日程汇总） | /oa | 182 | 1/0/0 | 0 | 0 | oa-approvals(3), auth(2), shell(1) …(+1) |  | 0 (0) | 3/1/0 | 2026-11-27 | 无数据 | 与 /work 工作台都汇总待办审批、公告、日程 | 合并候选（并入工作台） | 低 |
| **云文档（知识库与协同编辑）** `docs` | 文档 | 空间、文档树、Tiptap 协同编辑、评论、版本、回收站、分享 | /docs, /docs/[id], /docs/trash | 10196 | 3/5/28 | 7 | 98 | docs-files(36), auth(17), docs-database(8) …(+12) | docs-files(21), ai-actions(16), docs-whiteboard(10) …(+17) | 14 (1823) | 31/1/3 | 2026-12-15 | 无数据 |  | 保留（核心） | 高 |
| **文件上传、导入导出与预览** `docs-files` | 文档 | 上传原始文件、docx/pdf/pptx 文本抽取与预览、Markdown/Zip 导入导出 | — | 8182 | 0/8/0 | 0 | 80 | docs(21), auth(7), docs-database(6) …(+6) | docs(36), pms-tasks(14), deliverables(12) …(+8) | 8 (1042) | 10/1/1 | 2026-12-15 | 无数据 |  | 保留 | 高 |
| **文档内数据库（旧多维表）** `docs-database` | 文档 | 文档内嵌数据库：属性、视图、行、关联、Schema 历史 | — | 4352 | 0/11/0 | 3 | 71 | base(28), docs(9), docs-graph(3) …(+3) | base(42), ai-actions(9), docs(8) …(+3) | 9 (230) | 10/1/0 | 2026-12-07 | 无数据 | /api/docs/databases/*（11 个端点、server.ts 1,819 行）与 /api/base/[app]/[table]/*（Base 的 doc 行源 sources/doc.ts）是同一份数据的两套 HTTP 接口；UI 已经是 BaseWorkspace | 合并（服务端 API 并入 Base） | 中 |
| **白板** `docs-whiteboard` | 文档 | 文档类型白板（画布、图形） | — | 3190 | 0/1/0 | 0 | 11 | docs(10), mobile(5), docs-graph(4) …(+1) | docs(7), docs-files(3), docs-graph(1) | 3 (607) | 8/1/0 | 2026-12-05 | 无数据 |  | 待使用数据 | 低 |
| **双链、反链与知识图谱** `docs-graph` | 文档 | [[wikilink]] 双链、反向链接面板、知识图谱可视化 | /docs/graph | 2691 | 1/2/0 | 1 | 18 | docs(6), auth(3), docs-whiteboard(1) …(+1) | docs(8), docs-whiteboard(4), docs-database(3) …(+2) | 0 (0) | 4/1/1 | 2026-12-08 | 无数据 |  | 待使用数据（候选：隐藏知识图谱页） | 低 |
| **多维表格引擎 Base** `base` | 多维表格 | 通用表格引擎：字段/公式/视图/查询、行源适配（文档、PMS 实体） | — | 12030 | 0/8/0 | 3 | 65 | docs-database(42), pms(7), docs-files(3) …(+9) | docs-database(28), pms-tasks(13), pms(11) …(+3) | 24 (4329) | 16/3/6 | 2026-12-13 | 无数据 |  | 保留（底座） | 高 |
| **任务交付物** `deliverables` | 多维表格 | 任务单元格上的交付物文件版本、预览与搜索 | — | 1386 | 0/3/0 | 1 | 9 | docs-files(12), base(10), auth(3) …(+1) | pms(2), pms-tasks(2), base(2) …(+3) | 4 (0) | 8/2/3 | 2026-12-15 | 无数据 |  | 保留 | 高 |
| **项目管理（项目/里程碑/成员/工时）** `pms` | PMS | 项目列表与详情、里程碑、成员、工时、时间线 | /pms, /pms/projects/[id] | 4784 | 2/0/22 | 4 | 67 | orca(24), pms-tasks(24), crm(12) …(+14) | pms-tasks(22), orca(21), base(7) …(+9) | 27 (1203) | 40/15/21 | 2026-12-15 | 无数据 | 项目页同时有自研的 看板/列表/时间线 三个页签（task-board / task-list / timeline，约 1,090 行）和 Base 的「多维表格」页签（预置 表格/状态看板/甘特 视图） | 保留（核心）；项目页任务视图待合并 | 中 |
| **任务中心与任务** `pms-tasks` | PMS | 统一任务中心、我的任务、任务抽屉、附件、协作者、任务类型 | /pms/my-tasks, /pms/tasks, /pms/tasks/[id] | 8487 | 3/4/0 | 4 | 74 | orca(29), pms(22), crm(14) …(+14) | pms(24), orca(19), im-task-cards(12) …(+9) | 17 (408) | 36/15/24 | 2026-12-15 | 无数据 |  | 保留（核心） | 高 |
| **CRM 客户** `crm` | 业务套件 | 客户、联系人、商机、跟进记录、销售概览 | /crm, /crm/customers, /crm/customers/[id] …(+3) | 4105 | 6/0/14 | 4 | 28 | auth(16), mobile(10), im-biz(4) …(+6) | pms-tasks(14), pms(12), ai-actions(2) | 1 (0) | 15/3/2 | 2026-12-13 | 无数据 | 客户详情页的 订单/应收/运输 页签、商机转销售单、登记回款都依赖 ERP / 财务 / TMS | 保留（产品待定） | 低 |
| **ERP 产品/采购/销售** `erp` | 业务套件 | 产品、供应商、采购订单、销售订单 | /erp, /erp/products, /erp/products/[id] …(+10) | 3528 | 13/0/13 | 6 | 13 | auth(22), mobile(6), oa-approvals(2) …(+3) | finance(13) | 0 (0) | 5/2/0 | 2026-11-30 | 无数据 | 依赖 WMS 出库、TMS 运输、财务收付款与 OA 审批（APP_REQUIRES） | 隐藏 → 下架候选（产品待定） | 低 |
| **财务** `finance` | 业务套件 | 应收应付发票、收付款、记账凭证、科目余额 | /finance, /finance/accounts, /finance/invoices …(+5) | 2110 | 8/0/5 | 5 | 8 | erp(13), auth(9), mobile(6) …(+4) | other(2), erp(2), oa-approvals(2) …(+2) | 1 (0) | 7/2/0 | 2026-12-05 | 无数据 | 费用报销审批通过后自动记账（approval-hooks） | 隐藏 → 下架候选（产品待定） | 低 |
| **WMS 仓储** `wms` | 业务套件 | 仓库库位、库存、入库/出库单、库存流水 | /wms, /wms/inbound, /wms/inbound/[id] …(+6) | 3227 | 9/0/13 | 8 | 11 | auth(12), mobile(5), oa-approvals(1) …(+2) | tms(6), other(2), org-admin(2) …(+1) | 0 (0) | 7/2/0 | 2026-11-30 | 无数据 | settings/audit 页借用了 wms 的分页组件与参数工具（错放的通用代码） | 隐藏 → 下架候选（产品待定） | 低 |
| **TMS 运输** `tms` | 业务套件 | 运输单、车辆、司机、线路、调度 | /tms, /tms/drivers, /tms/orders …(+3) | 2387 | 6/0/12 | 5 | 0 | auth(12), wms(6), mobile(4) …(+3) |  | 0 (0) | 5/1/0 | 2026-11-30 | 无数据 |  | 隐藏 → 下架候选（产品待定） | 低 |
| **AI 助手核心（模型服务/Agent/对话）** `ai-core` | AI | OpenAI 兼容与 Hermes 模型服务、Agent 管理、IM 内 AI 对话与工具调用 | /settings/ai | 7198 | 1/2/46 | 4 | 128 | ai-actions(11), ai-hermes-ext(9), ai-capabilities(9) …(+14) | ai-hermes-ext(25), im(18), ai-capabilities(18) …(+13) | 41 (6486) | 29/4/5 | 2026-12-15 | 无数据 | IM 机器人三套并存（见 webhook-bots） | 保留（核心方向） | 中 |
| **AI 统一动作网关** `ai-actions` | AI | 56 个业务动作目录、L1/L2/L3 风险分级确认、撤销、多步计划、信任策略 | — | 7678 | 0/0/0 | 3 | 34 | docs(16), im(14), ai-core(12) …(+19) | ai-studio(18), ai-core(11), im(2) …(+2) | 21 (2052) | 21/2/9 | 2026-12-15 | 无数据 |  | 保留 | 高 |
| **AI Studio 侧栏与协作中心** `ai-studio` | AI | Cmd+J 侧栏、页面上下文、/studio 待办/Agent/活动/信任四个页签、场景剧本 | /studio | 4265 | 1/1/13 | 0 | 30 | ai-actions(18), ai-core(13), im(10) …(+15) | shell(6), im(4), crm(3) …(+10) | 6 (428) | 11/2/4 | 2026-12-14 | 无数据 | AI 对话有两个入口：IM 里的 Agent 私聊与 Cmd+J 侧栏（会话都是 studio 标记的私聊） | 保留 | 中 |
| **Agent 主动巡检** `ai-proactive` | AI | 定时让 Agent 主动巡检并推送到私聊（调度器） | — | 2960 | 0/0/0 | 4 | 17 | ai-core(15), ai-actions(2), ai-hermes-ext(2) …(+4) | ai-core(7), ai-studio(6), ai-actions(2) …(+2) | 4 (79) | 4/0/1 | 2026-12-15 | 无数据 | 与 ai-hermes-ext 的 Hermes 定时推送、ai-daily-report 都是「定时把 AI 内容推给人」 | 待使用数据（候选：与 Hermes 推送合并） | 低 |
| **Hermes 配对、推送与 MCP** `ai-hermes-ext` | AI | Hermes 一键配对脚本、Hermes 定时推送、对外 MCP 服务凭据与授权 | — | 3920 | 0/4/0 | 6 | 11 | ai-core(25), im(4), webhook-bots(4) …(+2) | ai-core(9), ai-proactive(2) | 7 (357) | 11/1/1 | 2026-12-15 | 无数据 | 见 ai-proactive | 待使用数据 | 低 |
| **AI 多模态能力（语音/向量/重排/语义检索）** `ai-capabilities` | AI | 语音转写、Embedding、Rerank、文档与交付物语义检索、模型能力目录 | — | 2812 | 0/4/0 | 4 | 15 | ai-core(18), auth(2), webhook-bots(2) | ai-core(9), im(2), ai-studio(1) …(+3) | 5 (1115) | 6/1/3 | 2026-12-15 | 无数据 |  | 保留 | 中 |
| **AI 日报** `ai-daily-report` | AI | 工作台 AI 日报卡片与生成接口 | — | 770 | 0/1/0 | 0 | 4 | ai-core(7), auth(2), pms-tasks(2) …(+4) | workbench(4) | 2 (59) | 9/2/3 | 2026-12-14 | 无数据 | 见 ai-proactive | 保留 | 中 |
| **文档内联 AI** `ai-inline` | AI | 文档编辑器内联 AI 改写/续写 | — | 239 | 0/1/0 | 0 | 2 | ai-core(6), docs(2), auth(1) …(+1) | docs(2) | 0 (0) | 2/1/0 | 2026-12-05 | 无数据 |  | 保留 | 中 |
| **Orca 研发协同插件** `orca` | Orca 插件 | 连接开发机 Orca：节点桥接、仓库/Bot/会话同步、任务派单与运行轮次、/orca 管理台 | /orca | 45081 | 1/41/33 | 33 | 120 | realtime(26), auth(24), pms(21) …(+14) | im(32), pms-tasks(29), pms(24) …(+16) | 96 (46281) | 123/80/123 | 2026-12-15 | 无数据 | 15 个 /api/orca/* 端点没有任何前端或桥接脚本调用，只被测试调用；同一服务链路已由 src/app/(app)/orca/actions.ts 的 Server Action 提供 | 保留为默认关闭的插件；整理冗余 REST 端点 | 中 |
| **内嵌网页浏览器** `browser` | 平台 | 导航栏固定网页书签、内嵌网页工作区、分享网页 | — | 3243 | 0/1/0 | 0 | 14 | desktop(4), im(4), mobile(3) …(+4) | shell(7), ai-studio(2), workbench(2) …(+3) | 3 (788) | 5/0/2 | 2026-12-15 | 无数据 |  | 待使用数据 | 低 |
| **Android 移动端** `mobile` | 多端 | Capacitor 安卓壳、手机布局、APK 发布与版本检查 | /download/android | 5026 | 1/1/0 | 0 | 115 | browser(1), shell(1) | im(11), crm(10), docs(8) …(+24) | 6 (320) | 27/11/3 | 2026-12-15 | 无数据 |  | 保留 | 中 |
| **桌面一体包（Tauri）** `desktop` | 多端 | Tauri 桌面壳、内置服务端与 SQL 迁移、桌面通知 | — | 5634 | 0/0/0 | 0 | 13 | docs-files(1), browser(1) | shell(4), browser(4), deploy(3) …(+2) | 33 (4010) | 42/4/16 | 2026-12-15 | 无数据 | 与 Docker/NAS 部署是两种发行形态，各自维护迁移与服务端入口 | 待负责人决定 | 低 |
| **Docker / NAS 部署** `deploy` | 多端 | 镜像构建推送、standalone 服务入口、NAS 更新脚本 | — | 1669 | 0/0/0 | 0 | 0 | desktop(3), docs-files(1) |  | 2 (247) | 12/0/2 | 2026-12-15 | 无数据 |  | 保留 | 高 |

## 各功能的代码位置、表与候选动作理由

### 应用外壳与导航（`shell`）

- 职责：左侧导航栏、模块导航、命令面板(Cmd+K)、分屏、全局布局
- 代码位置：`src/components/shell/`、`src/lib/nav.ts`、`src/lib/shell/`、`src/app/(app)/layout.tsx`、`src/app/layout.tsx`、`src/app/(app)/page.tsx`、`src/app/not-found.tsx`、`src/app/(app)/forbidden/`、`src/app/manifest.ts`、`src/app/globals.css`、`src/app/favicon.ico`、`src/components/desktop/`（20 个文件，19 个代码文件，2187 行）
- 页面：/、/forbidden
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：org-admin(8)、browser(7)、ai-studio(6)、mobile(6)、auth(5)、desktop(4)、realtime(3)、docs(3)、im-calls(2)、orca(2)、im(1)、workbench(1)；被依赖：docs(3)、auth(3)、workbench(2)、pms(1)、app-switches(1)、contacts(1)、crm(1)、erp(1)、finance(1)、im(1)、ai-studio(1)、oa-home(1)、org-admin(1)、tms(1)、wms(1)、search(1)、mobile(1)
- 维护：35 次提交（fix 6，近 7 天 4），churn 4548 行，2026-11-19 → 2026-12-11；作者 MimoX×12 mimox×23
- 测试：4 个测试文件直接引用；按主归属 46 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：所有页面的外壳；被 22 处引用。

### 公共基础库与 UI 组件（`common`）

- 职责：UI 组件库、格式化、Markdown 渲染、编号序列、通用工具
- 代码位置：`src/components/ui/`、`src/components/oa/`、`src/lib/utils.ts`、`src/lib/format.ts`、`src/lib/labels.ts`、`src/lib/action.ts`、`src/lib/stale-action.ts`、`src/lib/client-id.ts`、`src/lib/clipboard.ts`、`src/lib/simple-markdown.ts`、`src/lib/sequence.ts`、`src/lib/db.ts`、`src/lib/swipe-deck.ts`、`src/lib/pinyin.ts`、`src/lib/letter-index.ts`、`src/lib/ws-url.ts`、`src/types/`、`src/generated/`、`eslint-rules/`、`eslint.config.mjs`、`public/`（79 个文件，43 个代码文件，4917 行）
- 页面：无
- API（0）：无静态调用方的 0 个
- 表（2）：Comment、Sequence
- 权限点：无
- 依赖于：mobile(7)、oa-approvals(2)、ai-core(1)、ai-studio(1)、auth(1)、org-admin(1)、realtime(1)、app-switches(1)；被依赖：orca(232)、crm(145)、erp(115)、docs(111)、wms(102)、pms-tasks(91)、pms(83)、finance(83)、oa-approvals(80)、im(70)、tms(68)、org-admin(53)、ai-core(48)、ai-studio(48)、base(47)、oa-announcements(31)、ai-hermes-ext(31)、webhook-bots(29)、docs-files(27)、contacts(26)、oa-calendar(24)、other(23)、inbox(21)、shell(18)、ai-actions(17)、docs-database(17)、docs-whiteboard(16)、ai-capabilities(15)、profile(14)、workbench(14)、browser(14)、auth(14)、orca-catalog(13)、ai-proactive(10)、deliverables(9)、app-switches(8)、im-task-cards(8)、docs-graph(7)、ai-daily-report(7)、oa-home(6)、im-calls(5)、im-biz(5)、mobile(5)、ai-inline(4)、realtime(2)、push(2)、search(1)
- 维护：51 次提交（fix 15，近 7 天 20），churn 7650 行，2026-11-19 → 2026-12-15；作者 mimox×34 MimoX×17
- 测试：163 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：1 个零引用文件（public/sw.js）；5 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留（清理死导出）**（置信度 高）：入度 1,819，全站依赖；原型 P1 删除了其中无人引用的导出。

### 登录、会话与首次安装（`auth`）

- 职责：登录、会话 Cookie、首次初始化向导、路由守卫(proxy)
- 代码位置：`src/lib/auth/`、`src/lib/setup/`、`src/proxy.ts`、`src/app/login/`、`src/app/setup/`（15 个文件，15 个代码文件，1153 行）
- 页面：/login、/setup
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：org-admin(4)、mobile(3)、shell(3)、app-switches(2)、docs(1)、inbox(1)、orca(1)、pms(1)、pms-tasks(1)、finance(1)；被依赖：orca(24)、erp(22)、docs(17)、crm(16)、im(16)、org-admin(15)、tms(12)、wms(12)、pms(11)、pms-tasks(11)、finance(9)、oa-approvals(9)、ai-core(8)、docs-files(7)、ai-actions(6)、shell(5)、realtime(4)、app-switches(4)、profile(4)、ai-studio(4)、workbench(4)、im-calls(4)、docs-graph(3)、deliverables(3)、inbox(2)、oa-announcements(2)、oa-calendar(2)、oa-home(2)、ai-daily-report(2)、ai-capabilities(2)、base(2)、orca-catalog(2)、search(2)、im-biz(2)、other(1)、contacts(1)、im-task-cards(1)、webhook-bots(1)、browser(1)、ai-inline(1)、docs-whiteboard(1)、push(1)、docs-database(1)、common(1)、ai-proactive(1)
- 维护：22 次提交（fix 1，近 7 天 5），churn 1475 行，2026-11-21 → 2026-12-15；作者 mimox×17 MimoX×5
- 测试：78 个测试文件直接引用；按主归属 1519 行测试代码
- 疑似死代码：0 个零引用文件；3 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：登录与守卫，入度 261。

### 组织与权限后台（`org-admin`）

- 职责：成员、部门、角色权限点与数据范围、操作审计
- 代码位置：`src/lib/permissions.ts`、`src/lib/audit-labels.ts`、`src/lib/audit-view.ts`、`src/app/(app)/settings/members/`、`src/app/(app)/settings/departments/`、`src/app/(app)/settings/roles/`、`src/app/(app)/settings/audit/`、`src/app/(app)/settings/actions.ts`、`src/app/(app)/settings/layout.tsx`、`src/app/(app)/settings/page.tsx`、`src/components/settings/department-tree.tsx`、`src/components/settings/dept-utils.ts`、`src/components/settings/member-dialogs.tsx`、`src/components/settings/members-table.tsx`、`src/components/settings/role-editor.tsx`、`src/components/settings/role-tabs.ts`、`src/components/settings/settings-nav.tsx`（17 个文件，17 个代码文件，2914 行）
- 页面：/settings、/settings/audit、/settings/departments、/settings/members、/settings/roles
- API（0）：无静态调用方的 0 个
- 表（5）：Role、UserRole、Department、User、AuditLog
- 权限点：无
- 依赖于：auth(15)、oa-approvals(4)、app-switches(2)、wms(2)、inbox(1)、docs(1)、shell(1)、orca(1)；被依赖：shell(8)、pms-tasks(5)、docs(4)、app-switches(4)、orca(4)、auth(4)、profile(3)、ai-core(3)、ai-studio(3)、pms(2)、crm(2)、base(2)、ai-actions(2)、docs-graph(1)、contacts(1)、finance(1)、im(1)、im-task-cards(1)、oa-approvals(1)、workbench(1)、ai-daily-report(1)、orca-catalog(1)、search(1)、docs-database(1)、im-biz(1)、common(1)
- 维护：28 次提交（fix 7，近 7 天 12），churn 4093 行，2026-11-21 → 2026-12-14；作者 MimoX×16 mimox×12
- 测试：15 个测试文件直接引用；按主归属 114 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：成员/部门/角色/审计是多租户办公的底座。

### 应用启停管理（`app-switches`）

- 职责：全局启用/停用各业务应用（运行时开关 AppSetting）与停用提示页
- 代码位置：`src/lib/apps.ts`、`src/lib/apps-store.ts`、`src/app/(app)/settings/apps/`、`src/app/(app)/app-disabled/`、`src/components/settings/app-toggle.tsx`（5 个文件，5 个代码文件，201 行）
- 页面：/app-disabled、/settings/apps
- API（0）：无静态调用方的 0 个
- 表（1）：AppSetting
- 权限点：无
- 依赖于：auth(4)、org-admin(4)、shell(1)；被依赖：base(3)、orca(2)、org-admin(2)、auth(2)、docs(1)、im(1)、ai-core(1)、ai-studio(1)、docs-files(1)、search(1)、im-biz(1)、common(1)
- 维护：7 次提交（fix 1，近 7 天 4），churn 351 行，2026-11-22 → 2026-12-15；作者 mimox×4 MimoX×3
- 测试：51 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留（作为第一阶段「隐藏」的工具；先补 CRM 页面的开关缺口）**（置信度 高）：已有运行时开关（AppSetting），页面 requirePermission、Server Action runAction、搜索/AI 工具/引用卡片都会检查；隐藏任何业务应用不需要改代码。缺口：CRM 客户/商机详情页不检查 ERP/财务/TMS 是否启用，停用后仍显示订单/应收/运输页签与入口（verify-oa 冒烟在 P3 上发现，提交 2bc8546 修复）。

### 个人资料与「我的」（`profile`）

- 职责：个人资料设置、手机端「我的」页与通知偏好
- 代码位置：`src/app/(app)/settings/profile/`、`src/app/(app)/me/`、`src/components/settings/profile-form.tsx`（9 个文件，9 个代码文件，747 行）
- 页面：/me、/me/notifications、/me/notifications/guide、/settings/profile
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：auth(4)、mobile(4)、org-admin(3)、im(2)、realtime(1)、im-calls(1)；被依赖：无
- 维护：10 次提交（fix 2，近 7 天 0），churn 903 行，2026-11-21 → 2026-12-02；作者 mimox×10
- 测试：2 个测试文件直接引用；按主归属 24 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：个人设置与手机「我的」。

### 工作台（`workbench`）

- 职责：/work 首页：应用磁贴、待办卡片、固定到导航栏
- 代码位置：`src/app/(app)/work/`（5 个文件，5 个代码文件，907 行）
- 页面：/work
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：auth(4)、ai-daily-report(4)、oa-approvals(3)、orca(3)、shell(2)、browser(2)、pms-tasks(2)、ai-studio(2)、org-admin(1)、docs(1)、pms(1)、ai-core(1)；被依赖：pms(2)、shell(1)
- 维护：23 次提交（fix 4，近 7 天 5），churn 1815 行，2026-11-22 → 2026-12-12；作者 MimoX×9 mimox×14
- 测试：0 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：与 /oa 工作台页（oa-home）都做待办汇总
- **候选动作：保留**（置信度 高）：默认首页。

### 收件箱与站内通知（`inbox`）

- 职责：站内通知列表、未读计数、通知派发
- 代码位置：`src/app/(app)/inbox/`、`src/lib/inbox/`、`src/app/api/notifications/`、`src/lib/services/notify.ts`（7 个文件，7 个代码文件，547 行）
- 页面：/inbox
- API（1）：无静态调用方的 0 个
- 表（1）：Notification
- 权限点：无
- 依赖于：im(3)、mobile(2)、auth(2)、oa-approvals(1)、webhook-bots(1)、realtime(1)；被依赖：orca(18)、ai-actions(6)、ai-core(4)、oa-approvals(4)、ai-hermes-ext(3)、other(2)、pms(2)、docs(2)、crm(2)、finance(2)、oa-announcements(2)、docs-files(2)、erp(1)、oa-calendar(1)、org-admin(1)、webhook-bots(1)、tms(1)、wms(1)、auth(1)、ai-proactive(1)
- 维护：5 次提交（fix 0，近 7 天 0），churn 652 行，2026-11-21 → 2026-12-05；作者 MimoX×2 mimox×3
- 测试：2 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：站内通知，被 orca / AI / 审批等 57 处引用。

### 移动推送（`push`）

- 职责：个推/极光/实时通道推送、错过消息补推
- 代码位置：`src/lib/push/`、`src/app/api/push/`（10 个文件，10 个代码文件，463 行）
- 页面：无
- API（1）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：realtime(3)、im(2)、auth(1)、orca(1)、webhook-bots(1)；被依赖：realtime(3)、im(1)、ai-core(1)
- 维护：6 次提交（fix 0，近 7 天 4），churn 567 行，2026-11-25 → 2026-12-15；作者 mimox×4 MimoX×2
- 测试：4 个测试文件直接引用；按主归属 231 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留（删除未实现的推送驱动桩）**（置信度 高）：jpush / getui 驱动只打印警告、从未实现，与 2026-11-27「暂不接入第三方推送」的决定一致；原型 P1 已删除。

### 全局搜索（`search`）

- 职责：Cmd+K 全局搜索接口（文档/任务/交付物/人/会话）
- 代码位置：`src/app/api/search/`（1 个文件，1 个代码文件，371 行）
- 页面：无
- API（1）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：auth(2)、ai-core(2)、orca(2)、pms-tasks(2)、org-admin(1)、app-switches(1)、contacts(1)、shell(1)、docs(1)、pms(1)、deliverables(1)、ai-capabilities(1)、oa-approvals(1)；被依赖：无
- 维护：16 次提交（fix 1，近 7 天 4），churn 566 行，2026-11-21 → 2026-12-14；作者 mimox×14 MimoX×2
- 测试：7 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：Cmd+K 全局搜索，覆盖文档/任务/交付物/人/会话。

### 实时事件通道（`realtime`）

- 职责：ws 实时服务(:1235)、事件发布、前端订阅
- 代码位置：`server/realtime.ts`、`src/lib/realtime/`、`src/components/realtime/`、`src/app/api/realtime-token/`（6 个文件，6 个代码文件，1094 行）
- 页面：无
- API（1）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：auth(4)、im(3)、push(3)、orca(2)、ai-proactive(1)、pms(1)、webhook-bots(1)、mobile(1)、im-calls(1)；被依赖：orca(26)、ai-actions(7)、im(6)、pms-tasks(4)、webhook-bots(4)、im-calls(4)、shell(3)、ai-core(3)、ai-studio(3)、push(3)、im-task-cards(2)、base(2)、contacts(1)、inbox(1)、profile(1)、ai-hermes-ext(1)、im-biz(1)、common(1)、ai-proactive(1)
- 维护：14 次提交（fix 0，近 7 天 3），churn 1380 行，2026-11-22 → 2026-12-15；作者 mimox×11 MimoX×3
- 测试：5 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：IM、AI、Orca 的实时事件底座，入度 74。

### 附件存储（`storage`）

- 职责：本地 / S3 附件存储抽象
- 代码位置：`src/lib/storage/`（4 个文件，4 个代码文件，256 行）
- 页面：无
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：无；被依赖：im(3)、orca(1)、pms-tasks(1)
- 维护：4 次提交（fix 0，近 7 天 1），churn 291 行，2026-11-22 → 2026-12-15；作者 mimox×4
- 测试：3 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：附件存储抽象。

### 通讯录（`contacts`）

- 职责：组织通讯录、拼音索引、联系人备注
- 代码位置：`src/app/(app)/contacts/`、`src/lib/contacts.ts`、`src/lib/im/remarks.ts`、`src/lib/im/remark-text.ts`、`src/components/im/remark-dialog.tsx`、`src/components/im/inline-remark-editor.tsx`（8 个文件，8 个代码文件，982 行）
- 页面：/contacts
- API（0）：无静态调用方的 0 个
- 表（1）：ContactRemark
- 权限点：无
- 依赖于：im(8)、ai-core(4)、orca(3)、oa-approvals(2)、auth(1)、org-admin(1)、shell(1)、realtime(1)；被依赖：im(6)、search(1)
- 维护：12 次提交（fix 2，近 7 天 1），churn 1420 行，2026-11-22 → 2026-12-12；作者 MimoX×2 mimox×10
- 测试：3 个测试文件直接引用；按主归属 146 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：与 org-admin 的成员列表都展示组织成员
- **候选动作：保留**（置信度 中）：IM 的通讯录入口。

### 即时消息（`im`）

- 职责：单聊/群聊、消息、回执、线程、文件、引用卡片
- 代码位置：`src/app/(app)/messages/`、`src/lib/im/`、`src/components/im/`、`src/app/api/im/conversations/`、`src/app/api/im/files/`、`src/app/api/im/upload/`、`src/app/api/im/refs/`、`src/app/api/im/share-targets/`（41 个文件，41 个代码文件，9894 行）
- 页面：/messages、/messages/[id]
- API（11）：无静态调用方的 0 个
- 表（5）：Conversation、ConversationMember、Message、MessageReaction、Attachment
- 权限点：无
- 依赖于：orca(32)、ai-core(18)、auth(16)、webhook-bots(16)、mobile(11)、im-biz(8)、oa-approvals(7)、docs-files(7)、contacts(6)、im-task-cards(6)、realtime(6)、docs(5)、ai-studio(4)、storage(3)、pms-tasks(3)、ai-actions(2)、ai-capabilities(2)、browser(1)、shell(1)、ai-proactive(1)、im-calls(1)、pms(1)、desktop(1)、org-admin(1)、app-switches(1)、deliverables(1)、push(1)；被依赖：ai-actions(14)、ai-studio(10)、orca(10)、contacts(8)、im-task-cards(8)、im-calls(7)、webhook-bots(6)、im-biz(6)、other(5)、browser(4)、ai-hermes-ext(4)、docs(3)、realtime(3)、crm(3)、inbox(3)、ai-core(3)、pms(2)、profile(2)、oa-approvals(2)、oa-calendar(2)、pms-tasks(2)、push(2)、ai-proactive(2)、shell(1)、docs-files(1)
- 维护：57 次提交（fix 9，近 7 天 16），churn 13500 行，2026-11-22 → 2026-12-15；作者 mimox×40 MimoX×17
- 测试：48 个测试文件直接引用；按主归属 2671 行测试代码
- 疑似死代码：0 个零引用文件；4 个无人引用的导出
- 使用证据：无数据
- 重叠：IM 里同时有三套机器人：Webhook 机器人、内置 AI Agent、Orca Bot
- **候选动作：保留（核心）**（置信度 高）：9,894 行、48 个测试文件直接引用；AI Studio、任务卡片、Orca Bot 会话都承载在 IM 上。

### 音视频通话（`im-calls`）

- 职责：IM 内 1:1/群音视频通话（RTC provider）
- 代码位置：`src/lib/im/call-service.ts`、`src/lib/rtc/`、`src/components/call/`、`src/app/api/im/calls/`（8 个文件，8 个代码文件，1690 行）
- 页面：无
- API（4）：无静态调用方的 0 个
- 表（1）：CallSession
- 权限点：无
- 依赖于：im(7)、auth(4)、realtime(4)、mobile(1)、desktop(1)、orca(1)；被依赖：shell(2)、oa-calendar(2)、realtime(1)、profile(1)、im(1)
- 维护：8 次提交（fix 2，近 7 天 3），churn 1847 行，2026-11-22 → 2026-12-15；作者 mimox×6 MimoX×2
- 测试：1 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：待使用数据（候选：隐藏）**（置信度 低）：1,690 行、只有 1 个测试文件直接引用；默认走 WebRTC 点对点（Google 公共 STUN），配置 LIVEKIT_* 后改走 LiveKit；生产上是否有人通话无数据（CallSession 表行数可回答）。

### 业务群（单据建群）（`im-biz`）

- 职责：从 CRM/ERP/PMS 等单据一键建业务群
- 代码位置：`src/lib/im/biz.ts`、`src/lib/im/biz-meta.ts`、`src/components/im/biz-group-button.tsx`（3 个文件，3 个代码文件，387 行）
- 页面：无
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：im(6)、auth(2)、org-admin(1)、app-switches(1)、realtime(1)；被依赖：im(8)、crm(4)、pms(2)、oa-calendar(2)、docs(1)、browser(1)
- 维护：5 次提交（fix 0，近 7 天 1），churn 416 行，2026-11-22 → 2026-12-15；作者 mimox×5
- 测试：0 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 中）：387 行，CRM/PMS/日程共用的业务群入口，无测试文件直接引用。

### 消息转任务与任务卡片（`im-task-cards`）

- 职责：从消息建任务、任务卡片、卡片上改状态
- 代码位置：`src/lib/im/task-cards.ts`、`src/app/(app)/messages/task-actions.ts`、`src/components/im/quick-task-dialog.tsx`、`src/components/im/quick-task-model.ts`、`src/components/im/task-source-chip.tsx`（5 个文件，5 个代码文件，1104 行）
- 页面：无
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：pms-tasks(12)、im(8)、orca(7)、oa-approvals(2)、base(2)、pms(2)、realtime(2)、auth(1)、docs(1)、org-admin(1)、webhook-bots(1)；被依赖：pms-tasks(7)、im(6)、orca(4)、pms(1)
- 维护：14 次提交（fix 6，近 7 天 12），churn 1468 行，2026-12-06 → 2026-12-14；作者 mimox×2 MimoX×12
- 测试：6 个测试文件直接引用；按主归属 154 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：消息转任务是统一任务中心（W6）的关键入口。

### 个人 Webhook 机器人（`webhook-bots`）

- 职责：个人私有 Webhook 机器人（入站/出站、投递日志、运行参数）
- 代码位置：`src/lib/im/webhook-`、`src/lib/im/bots.ts`、`src/app/api/im/webhooks/[connectorId]/`、`src/app/(app)/settings/webhooks/`、`src/components/settings/webhook-bots.tsx`、`src/components/im/webhook-run-config-bar.tsx`、`src/components/im/webhook-typing-indicator.tsx`、`src/components/im/run-options.tsx`（16 个文件，16 个代码文件，3335 行）
- 页面：/settings/webhooks
- API（2）：无静态调用方的 0 个
- 表（3）：WebhookConnector、WebhookConversationConfig、WebhookDeliveryLog
- 权限点：无
- 依赖于：orca-catalog(16)、im(6)、realtime(4)、oa-approvals(3)、mobile(2)、inbox(1)、auth(1)；被依赖：im(16)、orca(6)、ai-core(4)、ai-hermes-ext(4)、orca-catalog(4)、ai-capabilities(2)、other(1)、realtime(1)、inbox(1)、im-task-cards(1)、browser(1)、push(1)、ai-actions(1)
- 维护：21 次提交（fix 5，近 7 天 5），churn 4783 行，2026-11-22 → 2026-12-15；作者 mimox×17 MimoX×4
- 测试：17 个测试文件直接引用；按主归属 1716 行测试代码
- 疑似死代码：0 个零引用文件；3 个无人引用的导出
- 使用证据：无数据
- 重叠：与 ai-core（Agent 机器人）和 orca（Orca Bot）同为 IM 机器人
- **候选动作：保留（产品待定：是否与 AI Agent 合并）**（置信度 低）：3,335 行、17 个测试文件；三套机器人各自有配置页与投递链路，是否合并属于产品决定。

### Orca 模型目录同步（`orca-catalog`）

- 职责：Orca 模型目录快照、同步密钥、自定义模型
- 代码位置：`src/lib/im/orca-catalog`、`src/app/api/im/webhooks/orca-catalog/`、`src/components/settings/orca-catalog-panel.tsx`、`src/components/im/use-orca-catalog.ts`、`src/components/im/orca-agent-icons.generated.ts`、`src/components/im/agent-icon.tsx`、`scripts/orca/sync-catalog.mjs`、`scripts/orca/extract-agent-icons.mjs`、`docs/orca-catalog-sync.md`（14 个文件，13 个代码文件，3145 行）
- 页面：无
- API（3）：无静态调用方的 0 个
- 表（3）：OrcaCatalogSnapshot、OrcaCustomModel、OrcaCatalogSyncKey
- 权限点：无
- 依赖于：webhook-bots(4)、auth(2)、org-admin(1)、orca(1)；被依赖：webhook-bots(16)、orca(2)
- 维护：9 次提交（fix 2，近 7 天 4），churn 4326 行，2026-11-24 → 2026-12-15；作者 mimox×7 MimoX×2
- 测试：6 个测试文件直接引用；按主归属 862 行测试代码
- 疑似死代码：0 个零引用文件；2 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留（随 Webhook 机器人走）**（置信度 中）：只服务 Webhook 机器人的模型目录按钮（被 webhook-bots 引用 16 次）。

### 审批与流程设计（`oa-approvals`）

- 职责：发起/处理审批、审批流设计器、审批钩子（联动 ERP 等）
- 代码位置：`src/app/(app)/oa/approvals/`、`src/app/(app)/oa/flows/`、`src/lib/services/approval.ts`、`src/lib/services/approval-hooks.ts`、`src/lib/services/flows.ts`、`src/lib/oa/form.ts`、`src/lib/oa/validate.ts`、`src/lib/oa/types.ts`、`src/lib/oa/server.ts`、`src/lib/oa/visibility.ts`、`src/components/oa/dynamic-form.tsx`（26 个文件，26 个代码文件，3416 行）
- 页面：/oa/approvals、/oa/approvals/[id]、/oa/approvals/new、/oa/flows、/oa/flows/[id]、/oa/flows/new
- API（0）：无静态调用方的 0 个
- 表（3）：ApprovalFlow、ApprovalInstance、ApprovalTask
- 权限点：无
- 依赖于：auth(9)、mobile(4)、inbox(4)、ai-core(3)、im(2)、ai-studio(2)、finance(2)、ai-actions(1)、org-admin(1)、wms(1)；被依赖：im(7)、ai-core(7)、oa-announcements(6)、oa-calendar(6)、ai-actions(6)、other(4)、ai-studio(4)、org-admin(4)、oa-home(3)、pms-tasks(3)、webhook-bots(3)、workbench(3)、contacts(2)、erp(2)、im-task-cards(2)、orca(2)、common(2)、crm(1)、finance(1)、inbox(1)、tms(1)、wms(1)、ai-daily-report(1)、search(1)
- 维护：15 次提交（fix 1，近 7 天 1），churn 3975 行，2026-11-21 → 2026-12-08；作者 MimoX×4 mimox×11
- 测试：8 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留（核心）**（置信度 高）：审批是 OA 的核心卖点；被 IM、AI、公告、日程引用。

### 公告通知（`oa-announcements`）

- 职责：发布/置顶公告、已读回执
- 代码位置：`src/app/(app)/oa/announcements/`、`src/lib/oa/announcement-service.ts`（7 个文件，7 个代码文件，719 行）
- 页面：/oa/announcements、/oa/announcements/[id]
- API（0）：无静态调用方的 0 个
- 表（2）：Announcement、AnnouncementRead
- 权限点：无
- 依赖于：oa-approvals(6)、auth(2)、inbox(2)、mobile(2)；被依赖：ai-actions(1)
- 维护：6 次提交（fix 0，近 7 天 0），churn 939 行，2026-11-21 → 2026-12-05；作者 MimoX×2 mimox×4
- 测试：0 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 中）：719 行，无测试文件直接引用（AI 动作测试间接覆盖）。

### 日程会议（`oa-calendar`）

- 职责：个人/会议日程、参会人
- 代码位置：`src/app/(app)/oa/calendar/`、`src/lib/oa/calendar-service.ts`（7 个文件，7 个代码文件，2286 行）
- 页面：/oa/calendar
- API（0）：无静态调用方的 0 个
- 表（2）：CalendarEvent、EventAttendee
- 权限点：无
- 依赖于：oa-approvals(6)、mobile(2)、im-calls(2)、im(2)、im-biz(2)、auth(2)、ai-studio(1)、inbox(1)；被依赖：ai-actions(2)
- 维护：8 次提交（fix 2，近 7 天 0），churn 2872 行，2026-11-21 → 2026-12-05；作者 MimoX×3 mimox×5
- 测试：1 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 中）：2,286 行，1 个测试文件。

### OA 工作台页（`oa-home`）

- 职责：/oa 模块首页（待办审批、公告、日程汇总）
- 代码位置：`src/app/(app)/oa/page.tsx`、`src/app/(app)/oa/layout.tsx`（2 个文件，2 个代码文件，182 行）
- 页面：/oa
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：oa-approvals(3)、auth(2)、shell(1)、mobile(1)；被依赖：无
- 维护：3 次提交（fix 1，近 7 天 0），churn 191 行，2026-11-21 → 2026-11-27；作者 mimox×3
- 测试：0 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：与 /work 工作台都汇总待办审批、公告、日程
- **候选动作：合并候选（并入工作台）**（置信度 低）：182 行；两处首页并存，产品上是否保留 OA 模块首页待定。

### 云文档（知识库与协同编辑）（`docs`）

- 职责：空间、文档树、Tiptap 协同编辑、评论、版本、回收站、分享
- 代码位置：`src/app/(app)/docs/`、`src/lib/docs/`、`src/components/docs/`、`src/app/api/docs/`、`server/collab.ts`、`server/collab-server.ts`、`src/app/api/collab-token/`（63 个文件，63 个代码文件，10196 行）
- 页面：/docs、/docs/[id]、/docs/trash
- API（5）：无静态调用方的 0 个
- 表（7）：Space、SpaceMember、Document、DocumentFavorite、DocumentRecent、DocumentVersion、DocumentAttachment
- 权限点：docs:view、docs:edit、docs:space_create、docs:trash_empty
- 依赖于：docs-files(36)、auth(17)、docs-database(8)、docs-graph(8)、mobile(8)、docs-whiteboard(7)、org-admin(4)、shell(3)、im(3)、ai-studio(2)、inbox(2)、ai-inline(2)、ai-core(1)、im-biz(1)、app-switches(1)；被依赖：docs-files(21)、ai-actions(16)、docs-whiteboard(10)、docs-database(9)、docs-graph(6)、pms-tasks(6)、im(5)、orca(4)、other(3)、shell(3)、ai-studio(3)、base(3)、ai-inline(2)、pms(1)、ai-core(1)、im-task-cards(1)、org-admin(1)、workbench(1)、search(1)、auth(1)
- 维护：31 次提交（fix 1，近 7 天 3），churn 14288 行，2026-11-21 → 2026-12-15；作者 mimox×23 MimoX×8
- 测试：14 个测试文件直接引用；按主归属 1823 行测试代码
- 疑似死代码：0 个零引用文件；6 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留（核心）**（置信度 高）：10,196 行，被 AI、任务、交付物等引用 98 次。

### 文件上传、导入导出与预览（`docs-files`）

- 职责：上传原始文件、docx/pdf/pptx 文本抽取与预览、Markdown/Zip 导入导出
- 代码位置：`src/lib/docs/upload`、`src/lib/docs/extract`、`src/lib/docs/export-zip.ts`、`src/lib/docs/markdown.ts`、`src/app/api/docs/upload/`、`src/app/api/docs/import/`、`src/app/api/docs/[id]/file/`、`src/app/api/docs/[id]/export/`、`src/app/api/docs/spaces/`、`src/components/file-preview/`、`src/lib/file-preview/`、`src/components/docs/upload-dialog.tsx`、`src/components/docs/import-dialog.tsx`、`src/components/docs/file-doc-viewer.tsx`、`src/app/api/pdfjs/`、`scripts/desktop/pdfjs-assets.mjs`（46 个文件，46 个代码文件，8182 行）
- 页面：无
- API（8）：无静态调用方的 1 个：/api/pdfjs/[...path]
- 表（0）：无
- 权限点：无
- 依赖于：docs(21)、auth(7)、docs-database(6)、docs-whiteboard(3)、mobile(3)、docs-graph(2)、inbox(2)、im(1)、app-switches(1)；被依赖：docs(36)、pms-tasks(14)、deliverables(12)、im(7)、base(3)、orca(2)、ai-actions(2)、desktop(1)、deploy(1)、ai-studio(1)、ai-inline(1)
- 维护：10 次提交（fix 1，近 7 天 1），churn 8623 行，2026-11-21 → 2026-12-15；作者 mimox×8 MimoX×2
- 测试：8 个测试文件直接引用；按主归属 1042 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：多格式上传与预览，任务附件与交付物复用。

### 文档内数据库（旧多维表）（`docs-database`）

- 职责：文档内嵌数据库：属性、视图、行、关联、Schema 历史
- 代码位置：`src/lib/docs/database/`、`src/components/docs/database/`、`src/app/api/docs/databases/`、`src/components/docs/editor/database-view-node.tsx`（37 个文件，37 个代码文件，4352 行）
- 页面：无
- API（11）：无静态调用方的 2 个：/api/docs/databases/[id]/relation-targets、/api/docs/databases/[id]/relations
- 表（3）：DatabaseSchema、DatabaseSchemaVersion、DatabaseRowLink
- 权限点：无
- 依赖于：base(28)、docs(9)、docs-graph(3)、ai-studio(1)、auth(1)、org-admin(1)；被依赖：base(42)、ai-actions(9)、docs(8)、docs-files(6)、pms(4)、pms-tasks(2)
- 维护：10 次提交（fix 1，近 7 天 0），churn 17777 行，2026-11-22 → 2026-12-07；作者 MimoX×3 mimox×7
- 测试：9 个测试文件直接引用；按主归属 230 行测试代码
- 疑似死代码：6 个零引用文件（src/components/docs/database/property-dialogs.tsx、src/components/docs/database/toolbar-panels.tsx、src/components/docs/database/views/board-view.tsx、src/components/docs/database/views/calendar-view.tsx、src/components/docs/database/views/gallery-view.tsx、src/components/docs/database/views/table-view.tsx）；13 个无人引用的导出
- 使用证据：无数据
- 重叠：/api/docs/databases/*（11 个端点、server.ts 1,819 行）与 /api/base/[app]/[table]/*（Base 的 doc 行源 sources/doc.ts）是同一份数据的两套 HTTP 接口；UI 已经是 BaseWorkspace
- **候选动作：合并（服务端 API 并入 Base）**（置信度 中）：UI 已迁到 BaseWorkspace（只剩 2 行的再导出壳）；服务端仍保留旧 API，属于未完成的迁移。

### 白板（`docs-whiteboard`）

- 职责：文档类型白板（画布、图形）
- 代码位置：`src/lib/docs/whiteboard/`、`src/components/docs/whiteboard/`、`src/app/api/docs/whiteboards/`、`src/components/docs/editor/whiteboard-view-node.tsx`（11 个文件，11 个代码文件，3190 行）
- 页面：无
- API（1）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：docs(10)、mobile(5)、docs-graph(4)、auth(1)；被依赖：docs(7)、docs-files(3)、docs-graph(1)
- 维护：8 次提交（fix 1，近 7 天 0），churn 4002 行，2026-11-22 → 2026-12-05；作者 MimoX×1 mimox×7
- 测试：3 个测试文件直接引用；按主归属 607 行测试代码
- 疑似死代码：1 个零引用文件（src/lib/docs/whiteboard/text-align.test.ts）；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：待使用数据**（置信度 低）：3,190 行；唯一的测试文件放在 src/ 下，pnpm test 的 tests/** 通配从未运行它（原型 P1 已移入 tests/，12 个用例通过）。

### 双链、反链与知识图谱（`docs-graph`）

- 职责：[[wikilink]] 双链、反向链接面板、知识图谱可视化
- 代码位置：`src/lib/docs/graph/`、`src/lib/docs/links.ts`、`src/components/docs/graph/`、`src/app/(app)/docs/graph/`、`src/app/api/docs/graph/`、`src/app/api/docs/[id]/backlinks/`、`src/components/docs/backlinks-panel.tsx`、`src/components/docs/editor/wikilink-suggestion.tsx`、`scripts/backfill-doc-links.ts`（13 个文件，13 个代码文件，2691 行）
- 页面：/docs/graph
- API（2）：无静态调用方的 0 个
- 表（1）：DocumentLink
- 权限点：无
- 依赖于：docs(6)、auth(3)、docs-whiteboard(1)、org-admin(1)；被依赖：docs(8)、docs-whiteboard(4)、docs-database(3)、docs-files(2)、ai-actions(1)
- 维护：4 次提交（fix 1，近 7 天 1），churn 2909 行，2026-11-22 → 2026-12-08；作者 MimoX×1 mimox×3
- 测试：0 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：待使用数据（候选：隐藏知识图谱页）**（置信度 低）：2,691 行、0 个测试文件直接引用；双链/反链被文档编辑器使用，知识图谱可视化页是否有人用无数据。

### 多维表格引擎 Base（`base`）

- 职责：通用表格引擎：字段/公式/视图/查询、行源适配（文档、PMS 实体）
- 代码位置：`src/lib/base/`、`src/components/base/`、`src/app/api/base/`（54 个文件，54 个代码文件，12030 行）
- 页面：无
- API（8）：无静态调用方的 4 个：/api/base/[app]/[table]/fields、/api/base/[app]/[table]/query、/api/base/[app]/[table]/rows/[rowId]、/api/base/[app]/[table]/rows/bulk
- 表（3）：BaseApp、BaseTable、BaseView
- 权限点：无
- 依赖于：docs-database(42)、pms(7)、docs-files(3)、docs(3)、mobile(3)、app-switches(3)、auth(2)、deliverables(2)、realtime(2)、org-admin(2)、pms-tasks(2)、orca(1)；被依赖：docs-database(28)、pms-tasks(13)、pms(11)、deliverables(10)、im-task-cards(2)、orca(1)
- 维护：16 次提交（fix 3，近 7 天 6），churn 14021 行，2026-12-06 → 2026-12-13；作者 MimoX×7 mimox×9
- 测试：24 个测试文件直接引用；按主归属 4329 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留（底座）**（置信度 高）：多维表格引擎，承载任务中心与文档数据库；24 个测试文件。

### 任务交付物（`deliverables`）

- 职责：任务单元格上的交付物文件版本、预览与搜索
- 代码位置：`src/lib/base/server/deliverables.ts`、`src/lib/base/server/deliverable-search.ts`、`src/lib/base/server/file-response.ts`、`src/app/api/base/deliverables/`、`src/components/base/deliverable-panel.tsx`（7 个文件，7 个代码文件，1386 行）
- 页面：无
- API（3）：无静态调用方的 0 个
- 表（1）：BaseDeliverableVersion
- 权限点：无
- 依赖于：docs-files(12)、base(10)、auth(3)、ai-capabilities(1)；被依赖：pms(2)、pms-tasks(2)、base(2)、im(1)、search(1)、ai-actions(1)
- 维护：8 次提交（fix 2，近 7 天 3），churn 1548 行，2026-12-06 → 2026-12-15；作者 mimox×6 MimoX×2
- 测试：4 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：任务交付物版本，W6/W7 的核心。

### 项目管理（项目/里程碑/成员/工时）（`pms`）

- 职责：项目列表与详情、里程碑、成员、工时、时间线
- 代码位置：`src/app/(app)/pms/`、`src/lib/pms/`、`src/components/pms/`、`scripts/pms/`、`src/lib/base/server/entities/pms-project.ts`、`src/lib/base/server/entities/pms-milestone.ts`、`src/lib/base/server/entities/pms-timelog.ts`、`src/lib/base/templates/pms.ts`（26 个文件，26 个代码文件，4784 行）
- 页面：/pms、/pms/projects/[id]
- API（0）：无静态调用方的 0 个
- 表（4）：Project、ProjectMember、Milestone、TimeLog
- 权限点：pms:view、pms:write、pms:manage
- 依赖于：orca(24)、pms-tasks(24)、crm(12)、auth(11)、base(11)、mobile(6)、docs-database(4)、inbox(2)、deliverables(2)、ai-studio(2)、im-biz(2)、im(2)、workbench(2)、org-admin(2)、im-task-cards(1)、shell(1)、docs(1)；被依赖：pms-tasks(22)、orca(21)、base(7)、ai-actions(7)、ai-studio(2)、im-task-cards(2)、realtime(1)、im(1)、workbench(1)、ai-daily-report(1)、search(1)、auth(1)
- 维护：40 次提交（fix 15，近 7 天 21），churn 7047 行，2026-11-21 → 2026-12-15；作者 mimox×16 MimoX×24
- 测试：27 个测试文件直接引用；按主归属 1203 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：项目页同时有自研的 看板/列表/时间线 三个页签（task-board / task-list / timeline，约 1,090 行）和 Base 的「多维表格」页签（预置 表格/状态看板/甘特 视图）
- **候选动作：保留（核心）；项目页任务视图待合并**（置信度 中）：两套任务视图并存；合并属于产品取舍（自研看板的拖拽排序与里程碑时间线是否被 Base 视图替代）。

### 任务中心与任务（`pms-tasks`）

- 职责：统一任务中心、我的任务、任务抽屉、附件、协作者、任务类型
- 代码位置：`src/app/(app)/pms/tasks/`、`src/app/(app)/pms/my-tasks/`、`src/app/api/pms/tasks/`、`src/lib/pms/task-`、`src/components/pms/task-`、`src/components/pms/my-task-list.tsx`、`src/components/pms/mobile-task-list.tsx`、`src/lib/base/server/entities/pms-task.ts`（37 个文件，37 个代码文件，8487 行）
- 页面：/pms/my-tasks、/pms/tasks、/pms/tasks/[id]
- API（4）：无静态调用方的 0 个
- 表（4）：TaskType、Task、TaskCollaborator、TaskAttachment
- 权限点：无
- 依赖于：orca(29)、pms(22)、crm(14)、docs-files(14)、base(13)、auth(11)、im-task-cards(7)、mobile(6)、docs(6)、org-admin(5)、realtime(4)、ai-studio(3)、oa-approvals(3)、im(2)、deliverables(2)、docs-database(2)、storage(1)；被依赖：pms(24)、orca(19)、im-task-cards(12)、im(3)、ai-actions(3)、ai-core(2)、ai-studio(2)、workbench(2)、ai-daily-report(2)、base(2)、search(2)、auth(1)
- 维护：36 次提交（fix 15，近 7 天 24），churn 11744 行，2026-11-21 → 2026-12-15；作者 mimox×12 MimoX×24
- 测试：17 个测试文件直接引用；按主归属 408 行测试代码
- 疑似死代码：1 个零引用文件（src/components/pms/my-task-list.tsx）；7 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留（核心）**（置信度 高）：统一任务中心。

### CRM 客户（`crm`）

- 职责：客户、联系人、商机、跟进记录、销售概览
- 代码位置：`src/app/(app)/crm/`、`src/lib/crm/`、`src/components/crm/`（30 个文件，30 个代码文件，4105 行）
- 页面：/crm、/crm/customers、/crm/customers/[id]、/crm/followups、/crm/opportunities、/crm/opportunities/[id]
- API（0）：无静态调用方的 0 个
- 表（4）：Customer、Contact、Opportunity、FollowUp
- 权限点：crm:view、crm:write、crm:manage
- 依赖于：auth(16)、mobile(10)、im-biz(4)、ai-studio(3)、im(3)、org-admin(2)、inbox(2)、shell(1)、oa-approvals(1)；被依赖：pms-tasks(14)、pms(12)、ai-actions(2)
- 维护：15 次提交（fix 3，近 7 天 2），churn 5469 行，2026-11-21 → 2026-12-13；作者 MimoX×6 mimox×9
- 测试：1 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：客户详情页的 订单/应收/运输 页签、商机转销售单、登记回款都依赖 ERP / 财务 / TMS
- **候选动作：保留（产品待定）**（置信度 低）：4,105 行，只有 1 个测试文件直接引用；与业务套件深度耦合，去留需负责人决定。

### ERP 产品/采购/销售（`erp`）

- 职责：产品、供应商、采购订单、销售订单
- 代码位置：`src/app/(app)/erp/`、`src/lib/erp/`、`src/components/erp/`（29 个文件，29 个代码文件，3528 行）
- 页面：/erp、/erp/products、/erp/products/[id]、/erp/purchase、/erp/purchase/[id]、/erp/purchase/[id]/edit、/erp/purchase/new、/erp/sales、/erp/sales/[id]、/erp/sales/[id]/edit、/erp/sales/new、/erp/suppliers、/erp/suppliers/[id]
- API（0）：无静态调用方的 0 个
- 表（6）：Product、Supplier、PurchaseOrder、PurchaseOrderItem、SalesOrder、SalesOrderItem
- 权限点：erp:view、erp:product、erp:cost_view、erp:supplier、erp:purchase、erp:sales
- 依赖于：auth(22)、mobile(6)、oa-approvals(2)、finance(2)、inbox(1)、shell(1)；被依赖：finance(13)
- 维护：5 次提交（fix 2，近 7 天 0），churn 3823 行，2026-11-21 → 2026-11-30；作者 mimox×5
- 测试：0 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：依赖 WMS 出库、TMS 运输、财务收付款与 OA 审批（APP_REQUIRES）
- **候选动作：隐藏 → 下架候选（产品待定）**（置信度 低）：3,528 行、13 个页面、6 张表、0 个测试文件直接引用，最后一次改动 2026-11-30；没有生产使用数据。原型 P2 实测整组删除可行。

### 财务（`finance`）

- 职责：应收应付发票、收付款、记账凭证、科目余额
- 代码位置：`src/app/(app)/finance/`、`src/lib/finance/`、`src/components/finance/`、`src/lib/services/ledger.ts`（20 个文件，20 个代码文件，2110 行）
- 页面：/finance、/finance/accounts、/finance/invoices、/finance/invoices/[id]、/finance/payments、/finance/vouchers、/finance/vouchers/[id]、/finance/vouchers/new
- API（0）：无静态调用方的 0 个
- 表（5）：Account、JournalEntry、JournalLine、Invoice、Payment
- 权限点：finance:view、finance:payment、finance:voucher、finance:void
- 依赖于：erp(13)、auth(9)、mobile(6)、inbox(2)、shell(1)、org-admin(1)、oa-approvals(1)；被依赖：other(2)、erp(2)、oa-approvals(2)、auth(1)、ai-actions(1)
- 维护：7 次提交（fix 2，近 7 天 0），churn 2351 行，2026-11-21 → 2026-12-05；作者 MimoX×1 mimox×6
- 测试：1 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：费用报销审批通过后自动记账（approval-hooks）
- **候选动作：隐藏 → 下架候选（产品待定）**（置信度 低）：2,110 行、8 个页面、5 张表、0 个测试文件直接引用，最后一次改动 2026-12-05。

### WMS 仓储（`wms`）

- 职责：仓库库位、库存、入库/出库单、库存流水
- 代码位置：`src/app/(app)/wms/`、`src/lib/wms/`、`src/components/wms/`、`src/lib/services/inventory.ts`（24 个文件，24 个代码文件，3227 行）
- 页面：/wms、/wms/inbound、/wms/inbound/[id]、/wms/inventory、/wms/movements、/wms/outbound、/wms/outbound/[id]、/wms/warehouses、/wms/warehouses/[id]
- API（0）：无静态调用方的 0 个
- 表（8）：Warehouse、Location、Inventory、InboundOrder、InboundItem、OutboundOrder、OutboundItem、StockMovement
- 权限点：wms:view、wms:write、wms:manage
- 依赖于：auth(12)、mobile(5)、oa-approvals(1)、inbox(1)、shell(1)；被依赖：tms(6)、other(2)、org-admin(2)、oa-approvals(1)
- 维护：7 次提交（fix 2，近 7 天 0），churn 3421 行，2026-11-21 → 2026-11-30；作者 mimox×7
- 测试：0 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：settings/audit 页借用了 wms 的分页组件与参数工具（错放的通用代码）
- **候选动作：隐藏 → 下架候选（产品待定）**（置信度 低）：3,227 行、9 个页面、8 张表、0 个测试文件直接引用，最后一次改动 2026-11-30。

### TMS 运输（`tms`）

- 职责：运输单、车辆、司机、线路、调度
- 代码位置：`src/app/(app)/tms/`、`src/lib/tms/`、`src/components/tms/`（16 个文件，16 个代码文件，2387 行）
- 页面：/tms、/tms/drivers、/tms/orders、/tms/orders/[id]、/tms/routes、/tms/vehicles
- API（0）：无静态调用方的 0 个
- 表（5）：Vehicle、Driver、Route、TransportOrder、TransportEvent
- 权限点：tms:view、tms:write、tms:manage
- 依赖于：auth(12)、wms(6)、mobile(4)、oa-approvals(1)、inbox(1)、shell(1)；被依赖：无
- 维护：5 次提交（fix 1，近 7 天 0），churn 2534 行，2026-11-21 → 2026-11-30；作者 mimox×5
- 测试：0 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：隐藏 → 下架候选（产品待定）**（置信度 低）：2,387 行、6 个页面、5 张表、0 个测试文件，入度 0（没有任何其他功能引用它），最后一次改动 2026-11-30。

### AI 助手核心（模型服务/Agent/对话）（`ai-core`）

- 职责：OpenAI 兼容与 Hermes 模型服务、Agent 管理、IM 内 AI 对话与工具调用
- 代码位置：`src/lib/ai/`、`src/components/ai/`、`src/app/(app)/settings/ai/`、`src/components/settings/ai-`、`src/app/api/ai/agents/`、`src/app/(app)/messages/ai-actions.ts`、`src/components/im/ai-chat-toolbar.tsx`（31 个文件，31 个代码文件，7198 行）
- 页面：/settings/ai
- API（2）：无静态调用方的 1 个：/api/ai/agents/[id]
- 表（4）：AiProvider、AiAgent、AiHermesProfile、AiConversationState
- 权限点：无
- 依赖于：ai-actions(11)、ai-hermes-ext(9)、ai-capabilities(9)、auth(8)、oa-approvals(7)、ai-proactive(7)、inbox(4)、webhook-bots(4)、realtime(3)、im(3)、org-admin(3)、ai-studio(2)、pms-tasks(2)、mobile(1)、push(1)、app-switches(1)、docs(1)；被依赖：ai-hermes-ext(25)、im(18)、ai-capabilities(18)、ai-proactive(15)、ai-studio(13)、ai-actions(12)、ai-daily-report(7)、ai-inline(6)、contacts(4)、oa-approvals(3)、search(2)、other(1)、docs(1)、orca(1)、workbench(1)、common(1)
- 维护：29 次提交（fix 4，近 7 天 5），churn 9194 行，2026-12-02 → 2026-12-15；作者 mimox×20 MimoX×9
- 测试：41 个测试文件直接引用；按主归属 6486 行测试代码
- 疑似死代码：0 个零引用文件；4 个无人引用的导出
- 使用证据：无数据
- 重叠：IM 机器人三套并存（见 webhook-bots）
- **候选动作：保留（核心方向）**（置信度 中）：7,198 行、41 个测试文件；2026-12-05 决定以 AI 为基底。

### AI 统一动作网关（`ai-actions`）

- 职责：56 个业务动作目录、L1/L2/L3 风险分级确认、撤销、多步计划、信任策略
- 代码位置：`src/lib/ai/actions/`、`src/components/ai/action-card.tsx`、`src/components/ai/plan-card.tsx`、`src/lib/ai/drafts.ts`（24 个文件，24 个代码文件，7678 行）
- 页面：无
- API（0）：无静态调用方的 0 个
- 表（3）：AiActionDraft、AiActionPlan、AiTrustPolicy
- 权限点：无
- 依赖于：docs(16)、im(14)、ai-core(12)、docs-database(9)、realtime(7)、pms(7)、oa-approvals(6)、auth(6)、inbox(6)、orca(3)、pms-tasks(3)、oa-calendar(2)、org-admin(2)、crm(2)、docs-files(2)、ai-proactive(2)、finance(1)、ai-capabilities(1)、deliverables(1)、webhook-bots(1)、oa-announcements(1)、docs-graph(1)；被依赖：ai-studio(18)、ai-core(11)、im(2)、ai-proactive(2)、oa-approvals(1)
- 维护：21 次提交（fix 2，近 7 天 9），churn 8869 行，2026-12-02 → 2026-12-15；作者 mimox×10 MimoX×11
- 测试：21 个测试文件直接引用；按主归属 2052 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：57 个动作（56 个业务动作 + 计划），AI Studio 与 MCP 共用。

### AI Studio 侧栏与协作中心（`ai-studio`）

- 职责：Cmd+J 侧栏、页面上下文、/studio 待办/Agent/活动/信任四个页签、场景剧本
- 代码位置：`src/components/ai-studio/`、`src/lib/ai/studio/`、`src/app/(app)/studio/`、`src/app/api/ai/studio/`、`src/app/(app)/messages/studio-actions.ts`（23 个文件，23 个代码文件，4265 行）
- 页面：/studio
- API（1）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：ai-actions(18)、ai-core(13)、im(10)、ai-proactive(6)、oa-approvals(4)、auth(4)、org-admin(3)、realtime(3)、mobile(3)、docs(3)、browser(2)、pms(2)、pms-tasks(2)、app-switches(1)、ai-capabilities(1)、shell(1)、docs-files(1)、orca(1)；被依赖：shell(6)、im(4)、crm(3)、pms-tasks(3)、pms(2)、docs(2)、ai-core(2)、oa-approvals(2)、workbench(2)、oa-calendar(1)、browser(1)、docs-database(1)、common(1)
- 维护：11 次提交（fix 2，近 7 天 4），churn 5462 行，2026-12-05 → 2026-12-14；作者 MimoX×9 mimox×2
- 测试：6 个测试文件直接引用；按主归属 428 行测试代码
- 疑似死代码：0 个零引用文件；2 个无人引用的导出
- 使用证据：无数据
- 重叠：AI 对话有两个入口：IM 里的 Agent 私聊与 Cmd+J 侧栏（会话都是 studio 标记的私聊）
- **候选动作：保留**（置信度 中）：4,265 行，6 个测试文件。

### Agent 主动巡检（`ai-proactive`）

- 职责：定时让 Agent 主动巡检并推送到私聊（调度器）
- 代码位置：`src/lib/ai/agent-proactive`、`src/components/settings/ai-agent-proactive.tsx`（5 个文件，5 个代码文件，2960 行）
- 页面：无
- API（0）：无静态调用方的 0 个
- 表（4）：AiAgentProactiveConfig、AiAgentProactiveTarget、AiAgentProactiveTask、AiAgentProactiveLog
- 权限点：无
- 依赖于：ai-core(15)、ai-actions(2)、ai-hermes-ext(2)、im(2)、auth(1)、realtime(1)、inbox(1)；被依赖：ai-core(7)、ai-studio(6)、ai-actions(2)、realtime(1)、im(1)
- 维护：4 次提交（fix 0，近 7 天 1），churn 3411 行，2026-12-05 → 2026-12-15；作者 mimox×3 MimoX×1
- 测试：4 个测试文件直接引用；按主归属 79 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：与 ai-hermes-ext 的 Hermes 定时推送、ai-daily-report 都是「定时把 AI 内容推给人」
- **候选动作：待使用数据（候选：与 Hermes 推送合并）**（置信度 低）：2,960 行；三条定时推送链路并存，取舍需要使用数据与产品决定。

### Hermes 配对、推送与 MCP（`ai-hermes-ext`）

- 职责：Hermes 一键配对脚本、Hermes 定时推送、对外 MCP 服务凭据与授权
- 代码位置：`src/lib/ai/hermes-pair`、`src/lib/ai/hermes-push`、`src/lib/ai/hermes-profile-agents.ts`、`src/lib/ai/mcp.ts`、`src/app/api/ai/mcp/`、`src/app/api/ai/hermes/`、`src/components/settings/ai-hermes-pair.tsx`、`src/components/settings/ai-hermes-push.tsx`、`src/components/settings/ai-mcp.tsx`（13 个文件，13 个代码文件，3920 行）
- 页面：无
- API（4）：无静态调用方的 0 个
- 表（6）：AiMcpCredential、AiMcpGrant、AiHermesPairToken、AiHermesPushConfig、AiHermesPushTarget、AiHermesPushLog
- 权限点：无
- 依赖于：ai-core(25)、im(4)、webhook-bots(4)、inbox(3)、realtime(1)；被依赖：ai-core(9)、ai-proactive(2)
- 维护：11 次提交（fix 1，近 7 天 1），churn 4558 行，2026-12-03 → 2026-12-15；作者 mimox×7 MimoX×4
- 测试：7 个测试文件直接引用；按主归属 357 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：见 ai-proactive
- **候选动作：待使用数据**（置信度 低）：3,920 行、6 张表；Hermes 配对 / 推送 / MCP 是否在生产启用无数据。

### AI 多模态能力（语音/向量/重排/语义检索）（`ai-capabilities`）

- 职责：语音转写、Embedding、Rerank、文档与交付物语义检索、模型能力目录
- 代码位置：`src/lib/ai/speech.ts`、`src/lib/ai/wav.ts`、`src/lib/ai/voice-insert.ts`、`src/lib/ai/embeddings.ts`、`src/lib/ai/rerank.ts`、`src/lib/ai/semantic-core.ts`、`src/lib/ai/doc-semantic-search.ts`、`src/lib/ai/capability-`、`src/lib/ai/model-capabilities.ts`、`src/lib/ai/model-registry.ts`、`src/app/api/ai/audio/`、`src/app/api/ai/embeddings/`、`src/app/api/ai/rerank/`、`src/app/api/ai/capabilities/`、`src/components/settings/ai-capabilities.tsx`、`src/components/im/voice-input-button.tsx`（18 个文件，18 个代码文件，2812 行）
- 页面：无
- API（4）：无静态调用方的 2 个：/api/ai/embeddings、/api/ai/rerank
- 表（4）：AiModelCapability、AiModelDefault、AiDocEmbedding、BaseDeliverableEmbedding
- 权限点：无
- 依赖于：ai-core(18)、auth(2)、webhook-bots(2)；被依赖：ai-core(9)、im(2)、ai-studio(1)、deliverables(1)、search(1)、ai-actions(1)
- 维护：6 次提交（fix 1，近 7 天 3），churn 3501 行，2026-12-05 → 2026-12-15；作者 mimox×4 MimoX×2
- 测试：5 个测试文件直接引用；按主归属 1115 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 中）：语音、向量与语义检索被搜索与交付物复用。

### AI 日报（`ai-daily-report`）

- 职责：工作台 AI 日报卡片与生成接口
- 代码位置：`src/lib/ai/daily-report`、`src/app/api/ai/daily-report/`、`src/app/(app)/work/daily-report-card.tsx`、`src/app/(app)/work/daily-report-collapse.tsx`（6 个文件，6 个代码文件，770 行）
- 页面：无
- API（1）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：ai-core(7)、auth(2)、pms-tasks(2)、oa-approvals(1)、org-admin(1)、orca(1)、pms(1)；被依赖：workbench(4)
- 维护：9 次提交（fix 2，近 7 天 3），churn 1467 行，2026-12-02 → 2026-12-14；作者 MimoX×4 mimox×5
- 测试：2 个测试文件直接引用；按主归属 59 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：见 ai-proactive
- **候选动作：保留**（置信度 中）：770 行，工作台卡片。

### 文档内联 AI（`ai-inline`）

- 职责：文档编辑器内联 AI 改写/续写
- 代码位置：`src/app/api/ai/inline/`、`src/components/docs/editor/inline-ai.tsx`（2 个文件，2 个代码文件，239 行）
- 页面：无
- API（1）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：ai-core(6)、docs(2)、auth(1)、docs-files(1)；被依赖：docs(2)
- 维护：2 次提交（fix 1，近 7 天 0），churn 263 行，2026-12-02 → 2026-12-05；作者 MimoX×1 mimox×1
- 测试：0 个测试文件直接引用；按主归属 0 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 中）：239 行，文档内联 AI。

### Orca 研发协同插件（`orca`）

- 职责：连接开发机 Orca：节点桥接、仓库/Bot/会话同步、任务派单与运行轮次、/orca 管理台
- 代码位置：`src/lib/orca/`、`src/components/orca/`、`src/app/(app)/orca/`、`src/app/api/orca/`、`scripts/orca/oa-orca-bridge.mjs`、`src/components/pms/project-orca`、`src/components/pms/project-bot-members-live.tsx`（170 个文件，170 个代码文件，45081 行）
- 页面：/orca
- API（41）：无静态调用方的 15 个：/api/orca/bots/[id]/grants、/api/orca/bots/[id]/topics、/api/orca/bots/items/reply、/api/orca/projects/[projectId]/bot-members、/api/orca/projects/logical/[id]/bind、/api/orca/sessions/[id]/create-task、/api/orca/sessions/[id]/export-doc、/api/orca/sessions/[id]/reply、/api/orca/tasks/[taskId]/bind-item、/api/orca/tasks/[taskId]/consult、/api/orca/tasks/[taskId]/dispatch、/api/orca/tasks/[taskId]/item-reply、/api/orca/tasks/[taskId]/plan、/api/orca/tasks/[taskId]/pr、/api/orca/tasks/[taskId]/recover
- 表（33）：OrcaBridgeNode、OrcaBridgePairToken、OrcaHost、OrcaRepo、OrcaBot、OrcaSession、OrcaSessionEntry、ProjectOrcaBinding、ProjectOrcaBot、OrcaBotVirtualUser、OrcaBotGrant、TaskOrcaRun、TaskOrcaEvent、OrcaCommand、OrcaInstance、OrcaPeerLink、OrcaProject、OrcaProjectMergeOverride、OrcaProjectMergeSuggestion、OrcaHostSetup、OrcaWorktree、OrcaBotItem、OrcaBotItemLink、OrcaAutomation、OrcaRun、OrcaWorker、OrcaImThreadBinding、OrcaTaskLink、OrcaNativeGroup、OrcaNativeGroupMember、OrcaGroupBotMember、OrcaGroupBranch、OrcaGroupBranchRead
- 权限点：orca:view、orca:dispatch、orca:admin
- 依赖于：realtime(26)、auth(24)、pms(21)、pms-tasks(19)、inbox(18)、im(10)、webhook-bots(6)、org-admin(4)、im-task-cards(4)、docs(4)、orca-catalog(2)、oa-approvals(2)、app-switches(2)、docs-files(2)、ai-core(1)、base(1)、storage(1)；被依赖：im(32)、pms-tasks(29)、pms(24)、im-task-cards(7)、other(5)、contacts(3)、workbench(3)、ai-actions(3)、realtime(2)、shell(2)、search(2)、ai-studio(1)、org-admin(1)、ai-daily-report(1)、base(1)、im-calls(1)、orca-catalog(1)、push(1)、auth(1)
- 维护：123 次提交（fix 80，近 7 天 123），churn 85170 行，2026-12-08 → 2026-12-15；作者 mimox×19 MimoX×104
- 测试：96 个测试文件直接引用；按主归属 46281 行测试代码
- 疑似死代码：1 个零引用文件（src/components/orca/pair-node-dialog.tsx）；37 个无人引用的导出
- 使用证据：无数据
- 重叠：15 个 /api/orca/* 端点没有任何前端或桥接脚本调用，只被测试调用；同一服务链路已由 src/app/(app)/orca/actions.ts 的 Server Action 提供
- **候选动作：保留为默认关闭的插件；整理冗余 REST 端点**（置信度 中）：45,081 行代码 + 46,281 行测试（全仓最大），33 张表；123 个提交全部集中在 2026-12-08 之后的 8 天里，其中 80 个是 fix，维护成本最高。默认关闭（defaultEnabled: false）。

### 内嵌网页浏览器（`browser`）

- 职责：导航栏固定网页书签、内嵌网页工作区、分享网页
- 代码位置：`src/lib/browser/`、`src/components/browser/`、`src/app/api/browser/`、`src/app/(app)/work/web-full-link.tsx`（12 个文件，12 个代码文件，3243 行）
- 页面：无
- API（1）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：desktop(4)、im(4)、mobile(3)、auth(1)、ai-studio(1)、im-biz(1)、webhook-bots(1)；被依赖：shell(7)、ai-studio(2)、workbench(2)、desktop(1)、im(1)、mobile(1)
- 维护：5 次提交（fix 0，近 7 天 2），churn 4540 行，2026-11-26 → 2026-12-15；作者 mimox×2 MimoX×3
- 测试：3 个测试文件直接引用；按主归属 788 行测试代码
- 疑似死代码：0 个零引用文件；1 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：待使用数据**（置信度 低）：3,243 行，内嵌网页与网页书签；是否被使用无数据。

### Android 移动端（`mobile`）

- 职责：Capacitor 安卓壳、手机布局、APK 发布与版本检查
- 代码位置：`mobile/`、`src/components/mobile/`、`src/lib/mobile`、`src/app/api/mobile/`、`src/app/download/`、`scripts/mobile/`、`docs/mobile/`、`"docs/mobile/`（829 个文件，46 个代码文件，5026 行）
- 页面：/download/android
- API（1）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：browser(1)、shell(1)；被依赖：im(11)、crm(10)、docs(8)、common(7)、pms(6)、erp(6)、finance(6)、shell(6)、pms-tasks(6)、wms(5)、docs-whiteboard(5)、profile(4)、oa-approvals(4)、tms(4)、ai-studio(3)、browser(3)、base(3)、docs-files(3)、auth(3)、inbox(2)、oa-announcements(2)、oa-calendar(2)、webhook-bots(2)、realtime(1)、ai-core(1)、oa-home(1)、im-calls(1)
- 维护：27 次提交（fix 11，近 7 天 3），churn 42342 行，2026-11-25 → 2026-12-15；作者 mimox×23 MimoX×4
- 测试：6 个测试文件直接引用；按主归属 320 行测试代码
- 疑似死代码：0 个零引用文件；4 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 中）：Android 壳与手机布局；仓库里 docs/mobile 有 722 张截图（工作区 102 MB），是仓库体积的主要来源。

### 桌面一体包（Tauri）（`desktop`）

- 职责：Tauri 桌面壳、内置服务端与 SQL 迁移、桌面通知
- 代码位置：`desktop/`、`server/desktop/`、`src/lib/desktop`、`scripts/desktop/`（66 个文件，54 个代码文件，5634 行）
- 页面：无
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：docs-files(1)、browser(1)；被依赖：shell(4)、browser(4)、deploy(3)、im(1)、im-calls(1)
- 维护：42 次提交（fix 4，近 7 天 16），churn 16463 行，2026-11-22 → 2026-12-15；作者 mimox×26 MimoX×16
- 测试：33 个测试文件直接引用；按主归属 4010 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：与 Docker/NAS 部署是两种发行形态，各自维护迁移与服务端入口
- **候选动作：待负责人决定**（置信度 低）：5,634 行；桌面一体包需要手写 SQL 迁移（desktop/migrations 37 个）。

### Docker / NAS 部署（`deploy`）

- 职责：镜像构建推送、standalone 服务入口、NAS 更新脚本
- 代码位置：`Dockerfile`、`docker-compose.yml`、`.dockerignore`、`deploy/`、`scripts/docker/`、`server/standalone/`、`docs/NAS_DEPLOY.md`（13 个文件，7 个代码文件，1669 行）
- 页面：无
- API（0）：无静态调用方的 0 个
- 表（0）：无
- 权限点：无
- 依赖于：desktop(3)、docs-files(1)；被依赖：无
- 维护：12 次提交（fix 0，近 7 天 2），churn 2570 行，2026-11-22 → 2026-12-15；作者 mimox×11 MimoX×1
- 测试：2 个测试文件直接引用；按主归属 247 行测试代码
- 疑似死代码：0 个零引用文件；0 个无人引用的导出
- 使用证据：无数据
- 重叠：未发现
- **候选动作：保留**（置信度 高）：生产部署链路。


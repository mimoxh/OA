# 开发约定

一体化办公协作平台：文档 + OA + CRM + ERP（含财务）+ WMS + TMS + PMS。

## 技术栈

- Next.js 16（App Router，Turbopack，**未启用** cacheComponents，页面默认动态渲染）。动手前请阅读 `node_modules/next/dist/docs/` 中相关文档。
  - `params` / `searchParams` 是 Promise：`export default async function Page({ params }: PageProps<"/crm/customers/[id]">) { const { id } = await params; }`
  - 全局类型 `PageProps<"/route">`、`LayoutProps<"/route">` 由 `next typegen` 生成。
  - 中间件已更名为 `src/proxy.ts`（负责未登录跳转）。
- Prisma 7 + SQLite（`@prisma/adapter-better-sqlite3`），生成的客户端位于 `src/generated/prisma`。
  - 服务端：`import { db } from "@/lib/db"`；类型：`import type { Customer } from "@/generated/prisma/client"`。
  - 客户端组件里只能 `import type`，枚举值请使用字符串字面量。
  - SQLite 的 `contains` 默认对 ASCII 大小写不敏感，不支持 `mode: "insensitive"`。
- Tailwind CSS v4，设计令牌在 `src/app/globals.css`（`text-ink`、`text-ink-2`、`text-ink-3`、`border-line`、`bg-hover`、`bg-sidebar`、`bg-accent`、`bg-tag-*` 等）。
- Tiptap 3 + Yjs + Hocuspocus（实时协同），radix-ui，cmdk，sonner，recharts，lucide-react，date-fns。
- 文档附件存储在 `ATTACHMENT_DIR`（默认 `storage/attachments`，相对路径基于项目根目录），文件名以附件 id 命名、不入库；上限 10MB。
- 成员的个性化背景（`src/lib/profile-background/`）：图片存在 `$ATTACHMENT_DIR/profile-backgrounds/<uuid>`，`User.profileBg*` 只记类型、预设名或文件键与 MIME。`/api/users/[id]/background` 边收边写盘（PNG / JPG，上限 100MB），所以在 `src/proxy.ts` 的 matcher 里排除：proxy 会把请求体整份缓冲并在 60MB 处截断。登录、同源与本人校验都在路由里做。
- 二级面板用 `ContextPanel`，宽度规格写在 `src/components/shell/panel-specs.ts`，每个模块一个 localStorage 键。

## 目录

```
prisma/schema.prisma          全部数据模型（不要随意修改，需要改动时先说明）
prisma/seed/base.ts           基础数据（用户、角色、部门、科目、流程、仓库、产品、客户…）
prisma/seed/modules/*.ts      各模块示例业务数据
server/collab.ts              Hocuspocus 实时协同服务（端口 1234）
server/caldav.ts              手机日历的 CalDAV 服务（端口 1236，只监听 127.0.0.1）
src/lib/db.ts                 Prisma 客户端，Tx 类型
src/lib/auth/*                会话（JWT Cookie）、getCurrentUser / requireUser / requirePermission
src/lib/permissions.ts        权限点：<module>:view 加按职责拆分的动作（如 crm:write / crm:manage），任一动作隐含 view；admin 为超级管理员
src/lib/action.ts             runAction(permission, fn) —— Server Action 统一包装
src/lib/services/*            跨模块业务服务（库存、记账、审批引擎、业务流程编排、通知）
src/lib/labels.ts             所有状态枚举的中文名与颜色
src/lib/format.ts             金额、日期格式化
src/lib/nav.ts                侧边栏模块与菜单
src/components/ui/*           通用 UI 组件
src/components/shell/*        应用外壳（侧边栏、命令面板）
src/app/(app)/<module>/...    各模块页面
```

## 页面写法

```tsx
// src/app/(app)/crm/layout.tsx
export default async function Layout({ children }: LayoutProps<"/crm">) {
  await requirePermission("crm:view");
  return children;
}

// 列表页
export default async function Page({ searchParams }: PageProps<"/crm/customers">) {
  const user = await requireUser();
  const { q } = await searchParams;
  const rows = await db.customer.findMany({ ... });
  return (
    <>
      <TopBar crumbs={[{ label: "CRM 客户", href: "/crm" }, { label: "客户" }]} actions={<NewCustomerButton />} />
      <Page>
        <PageHeader icon="🏢" title="客户" description="…" />
        <Table>…</Table>
      </Page>
    </>
  );
}
```

## 业务列表：列设置与 CSV 导出

客户、销售订单、发票、库存四张列表的列、筛选和取数定义在 `src/lib/lists/<列表>.ts`，页面、列设置和导出都从这里取，登记在 `registry.ts`。

- 新增一列：在列表定义里加一项，写明 `kind`；受权限限制的列写 `requires`，没有该权限的人在表格、列设置和导出里都看不到它，对应的值还要在读取函数里按权限返回 `null`。单元格需要链接或状态点时，在页面的 `cells` 里按列 id 加一项，否则按类型显示文字。
- 个人列设置存在 `BaseView`，id 为 `prefs:list:<列表>:<用户>`，`tableKind` 为 `list`。不要把 `list` 加进 `TABLE_KINDS`，那会让它出现在多维表格里。
- 导出 `GET /api/lists/<列表>/export`：按当前筛选、当前可见列及顺序输出，单次最多 20000 行，写审计日志。数字列输出原始数值（`-2` 仍是 `-2`）；文本列以 `=`、`+`、`-`、`@` 开头时加单引号，防止被表格软件当成公式。
- 导出权限点是 `crm:export`、`erp:export`、`finance:export`、`wms:export`。全新安装时，经理有全部四项，仓库有 `wms:export`，财务有 `finance:export`，销售没有。

**发布说明要写明**：

- 仍用旧版 `<模块>:edit` 权限的角色，升级后自动获得对应模块的导出权限；不希望他们导出的，请在「设置 · 角色权限」里取消「导出」。
- 已经保存为新版权限的角色不会自动获得导出权限，需要手动勾选。
- 库存列表新增「成本价」「库存金额」两列，有「查看成本价」权限的成员默认能看到。
- 「设置 · 公司信息」可以填写公司名称，印在审批单、采购单、销售单和拣货单的抬头；不填则不显示。

## 打印单据

- 详情页放一份 `PrintSheet`（`src/components/print/print-sheet.tsx`），用 `PrintButton` 调用浏览器打印。打印样式只写在这个组件里，页面不要自己写 `@media print`。样板：`src/app/(app)/erp/purchase/[id]/purchase-print.tsx`。
- 打印内容会随页面下发到浏览器，看不到的金额必须在服务端去掉，并用 `PrintNote` 注明「本打印件不含单价与金额。」。
- 抬头传 `getCompanyName(db)`（`src/lib/company.ts`）。`AppSetting` 没有存值的列，公司名称写在 `key` 里：`company-name:<名称>`，最多一行；读写都走这个文件。

## 数据修改

- 每个模块一个 `actions.ts`（`"use server"`），每个导出函数都通过 `runAction("crm:write", async (user) => { ... })` 包装，用 zod 校验输入，修改后 `revalidatePath(...)`。抛出的 `Error` 文案（中文）会直接提示给用户。
- 客户端调用：
  ```tsx
  const { run, pending } = useAction();
  run(() => createCustomer(values), { success: "客户已创建", onSuccess: () => setOpen(false) });
  ```
- 涉及库存、记账、审批、跨模块单据流转时，**必须**在 `db.$transaction(async (tx) => ...)` 内调用 `src/lib/services/*` 中的函数，不要自行改库存或写凭证：
  - `inventory.ts`：`moveStock` / `reserveStock` / `releaseStock` / `transferStock` / `adjustStock`
  - `ledger.ts`：`postJournal`、`ACCOUNT` 科目常量
  - `approval.ts`：`startApproval` / `actOnApproval` / `withdrawApproval`；审批结束回调在 `approval-hooks.ts`，在审批事务内执行，只改状态、不发网络请求。流程没有步骤时 `startApproval` 会直接通过，不允许免审的业务要自己检查（见 `src/lib/workflow/server/publish.ts`）。工作流的人工审批用 `bizType = "workflow_node"`：回调只唤醒等待的节点，不触发流程原本的业务记账
  - `flows.ts`：采购审批通过 → 入库 → 应付；商机 → 销售订单 → 确认预占 → 出库 → 运输 → 签收 → 应收 → 收款
  - `notify.ts`：`notify(tx, {...})` 发站内通知，`audit(tx, {...})` 写操作日志
  - `src/lib/workflow/server/events.ts`：直接写任务状态或负责人的代码，写入后在同一事务、同一语句块里调用 `emitWorkflowEvent(tx, {...})`，工作流的事件触发依赖它；漏掉的由 `tests/workflow/task-write-points.test.ts` 拦住
  - `sequence.ts`：`nextNo(tx, "PO")` 生成单据号，`nextCode(tx, "CUS")` 生成编码

## PMS 项目客户 / 预算与 Base 视图偏好

- 项目预算在服务端和客户端共用纯解析器 `parseBudget`（`src/lib/pms/budget.ts`）：接受数字、字符串或 `null`；空字符串 / 空白 / `null` 表示清空为 `0`；可带 `¥` / `￥`、半角或全角千分位逗号与空格；非十进制数字（含十六进制、科学计数法）、负数、超过两位小数或超出 `999999999999.99` 都拒绝且整个写操作回滚。
- 项目关联客户由 `src/lib/pms/project-customer.ts` 统一判定：创建非内部项目、或更新时客户发生变化（含改为内部项目）要求 CRM 应用启用且操作人有 `crm:view`；目标客户还必须落在操作人的 `customerScopeWhere` 数据范围内，不存在的 id 与范围外 id 使用同一个错误文案。客户下拉数据只能通过 `loadProjectCustomerOptions` 加载；无权限时返回 `null`，页面不得把客户清单发给客户端。
- Base 表每「用户 × 表」有一行视图偏好，复用 `BaseView` 存储为 `scope="prefs"`、确定 id `prefs:<tableKind>:<tableRef>:<userId>`；这是内部控制行，不是用户视图，因此不需要 schema 迁移、不占 50 个视图上限，也不会出现在 `views` 列表，且不能通过普通视图读写删端点访问。
- API：`GET /api/base/:app/:table` 额外返回 `viewPrefs`（未设置时是空偏好，完整 `views` 保持自然顺序）；`PUT /api/base/:app/:table/view-prefs` 保存规范化后的顺序、隐藏预置视图与默认视图；`DELETE` 恢复空偏好。每份顺序 / 隐藏列表最多 200 个 id，形状错误为 422。
- 纯规则在 `src/lib/base/core/view-prefs.ts`：未知或已删除视图 id 被丢弃，只有预置视图能隐藏；不能把所有视图都隐藏，最后兜底重新显示 `preset_all`；隐藏默认视图会取消默认。`BaseWorkspace` 乐观应用拖拽 / 管理视图操作，保存失败回到最后一个服务端确认状态并提示；带 `initialViewId` 访问一个被隐藏的预置视图只在本次访问临时显示，不写回偏好。

## 任务手动排序与拖动改日期

- 顺序只有一份：项目任务的 `Task.sortOrder`，全项目成员共享（表格、看板、任务中心、我的任务都读它）；独立任务之间按各自可编辑的范围调整。没有新增字段或迁移。
- 接口：`PATCH /api/base/:app/:table/rows/:id` 带 `position: { anchorId, place: "before" | "after" }`，可与 `properties` 同时提交。服务端在写锁事务里由 `placeTask`（`src/lib/pms/service.ts`）取相邻两行的中间值；间隙太小时重排整个范围，并广播整表刷新。落点的行已不在返回 409，跨项目返回 422。
- 新任务的顺序值一律用 `nextTaskSortOrder`（`src/lib/pms/task-no.ts`），不要自己取最大值。
- 能不能排由 `reorderBlocker`（`src/components/base/lib/row-ops.ts`）和服务端各判一次；视图有排序时不能手动调整。前端先显示后确认，同一张表的移动逐个提交（`RowWriteQueue`），失败回到确认过的位置。
- 甘特图、日历的日期计算在 `src/components/base/lib/date-drag.ts`，按本地日期算；不要用 `toISOString().slice(0, 10)`，东八区早上会差一天。
- 桌面客户端里网页的 HTML5 拖放依赖 `disable_drag_drop_handler()`（`desktop/src-tauri/src/lib.rs`），去掉它手柄、看板和日历都会拖不动。

## 本地运行

```bash
pnpm install
pnpm db:reset      # 重建数据库并写入示例数据
pnpm dev           # web: http://localhost:3000，协同: ws://localhost:1234，实时: ws://localhost:1235，CalDAV: http://127.0.0.1:1236
```

演示账号密码均为 `123456`：admin@demo.com、ceo@demo.com、sales@demo.com、buyer@demo.com、wh@demo.com、dispatch@demo.com、driver@demo.com、pm@demo.com、dev@demo.com、finance@demo.com。

### 并行开发 / 测试隔离

同一目录可以并行运行多个实例，通过环境变量隔离构建目录、数据库和登录 Cookie：

```powershell
$env:NEXT_DIST_DIR=".next-crm"; $env:DATABASE_URL="file:./prisma/crm.db"; $env:SESSION_COOKIE_NAME="oa_session_crm"
pnpm db:push; pnpm db:seed
pnpm next dev --port 3103
```

Cookie 按主机名隔离、不分端口：用 `http://127.0.0.1:<port>` 打开隔离实例，并把 `COLLAB_PUBLIC_URL` / `REALTIME_PUBLIC_URL` 设成同一主机。以 http 跑生产构建（`next start`）时另设 `SESSION_COOKIE_SECURE=false`，生产环境的会话 Cookie 默认带 `Secure`。用 Orca 浏览器模拟手机时用 `orca viewport --width 390 --height 844 --scale 1 --mobile`（`--scale 3` 点击会落错位置），每次 `goto` 之后重新设置。

## 工作流

常驻能力（`permissions.ts` 的 `ALWAYS_ON_MODULES`），没有启停开关，应用管理里也不出现；谁能用只看 `workflow:*` 权限点，内置角色里只有超级管理员默认拥有。入口在 `/workflows`，链接一律用 `workflowHref()`（`href.ts`）生成；`/studio` 下的工作流旧地址会带着查询参数跳过来（`/studio` 本身跳到收件箱或设置，对照见 `src/lib/ai/studio/legacy-route.ts`）。代码在 `src/lib/workflow`：

- `core/`：定义的结构、表达式与校验，编辑器和服务端共用。`validateDefinition` 的 `draft` 只拦非法内容，允许没填完；`trial` / `publish` 再查完整性。
- `server/`：流程、发布、触发、执行器（由 `server/realtime.ts` 带起）与各类节点。每个入口都经 `access.ts` 校验。
- `connect/`：HTTP 连接、MCP Server、外部数据库与 Skill 的登记。对外请求一律走 `outbound.ts`，不要直接用 `fetch`；连接外部数据库同样要经过它的地址校验，并固定到校验过的地址（`src/lib/workflow/connect/databases.ts`）。
- `editor/`：画布的纯逻辑，不依赖 React。

几条约束：

- 草稿改动在画布上，或由本人让 AI 助手经动作网关修改；保存、发布、运行都由人触发或拍板。画布「AI 生成」（`src/lib/workflow/server/generate.ts`）只返回校验过的定义，不保存；模型给的定义不合法时只列出问题，不进画布。
- OA 动作节点的类型都是 `action`，用可选的 `config.module` 区分业务模块（`core/action-modules.ts`），名称、图标与可选的动作由它决定。执行、审批、判级、出口与外部内容检查只看 `actionKey`。
  - `ACTION_MODULES` 的值写进了流程定义，只能增加，不能改名或删除，否则存量流程整份读不出来。动作属于哪个模块取自动作目录的 `domain`，给动作换域等于让存量节点对不上，先想好怎么处理。
  - 没有 `module` 的是旧版通用节点，照常编辑和运行，不批量升级。解析时不补默认值：补了会改变已发布版本的 `contentHash`。
  - 动作与模块对不上报 `module_mismatch`：画布列入待补齐，检查、送审与 AI 生成时拦，补丁只拦这次修改造成的；保存草稿不拦，**试运行与执行时也不查**，目录调整不能让已发布的流程停掉。
  - 模块的颜色只写在 `src/components/workflow/canvas/canvas.css`；新增模块时同时加颜色、图标（`node-icon.tsx`）与名称。给 AI 的模块说明由 `actionModuleGuide` 从动作目录生成，不要手写动作清单。
- 用描述修改现有流程时，模型只返回补丁，由纯函数 `core/patch.ts` 的 `applyPatch` 应用：任何一步不成立就整份作废，没提到的节点逐字节不变。应用后仍要跑 `validateDefinition`。发给模型的内容超过上限时直接报错，不截断。
- 正式版本的内容固定（`contentHash`）。运行与重跑以运行身份此刻的权限执行。
- 送审预览与提交走同一套检查（`src/lib/workflow/server/publish.ts`）：逐个节点调用适配器的规则，再按连接、MCP 工具、Skill、外部数据库与子流程此刻的登记核对，回滚也一样。新增节点类型或限制时在这里接上，不能只靠前端。
- 审批单要让审批人看到会执行什么：`publish.ts` 的 `reviewItems` 列出脚本与 SQL 全文、数据库名与读写方式、等待规则和子流程锁定的版本，`effectOf` 列出有副作用的节点，子流程里的逐层展开（`子流程 › 节点`）。新增会执行代码、写外部系统或引用流程的节点时两处都要接上。文字写进表单字段 `contents`，结构化内容在 `contentItems`；旧实例的审批表单里没有 `contents`，由审批详情页补上。
- 含有 SQL 节点（两种来源都算）的草稿只有 `workflow:manage` 能保存、打补丁、试运行、送审和回滚。新增会写草稿或建立版本的入口时，调用 `src/lib/workflow/server/access.ts` 的 `assertSqlAllowed`。审批通过的版本不再要求运行者有这项权限；没经过审批的外部库语句在执行时再查一次（`src/lib/workflow/server/nodes/sql-node.ts`）。
- OA 写动作不需要 `ai:use` 或 AI 助手：待确认的操作进收件箱「待我处理」，执行回执进「已执行」，通知链到 `/inbox?filter=workflow`（`ai/actions/receipt-sink.ts`、`src/lib/inbox/workflow.ts`）。只有运行身份本人能看和操作，超级管理员也不例外；通知只写流程和动作的名称，不写业务内容。
- 连接、MCP Server、外部数据库、Skill 有引用时不能删除，范围见 `src/lib/workflow/server/references.ts`；用到外部数据库的节点要把 id 放在 `config.databaseId`；历史版本不算引用。引用列表里打不开的流程只给数量，不给名称，`workflow:manage` 也一样。
- MCP 工具的读写只认管理员的标注，对方自称的 `readOnlyHint` 只展示。只读的试运行会真实调用、中断后重做；其余一律按写入。发布时固定一份，与现值不一致时按写入。
- 外部内容不能进入 AI 的系统提示词（`core/untrusted.ts`）：来源有 MCP、外部数据库、子流程的 `output` 和开启了状态码分支的 HTTP 响应；经 JS、OA 查询的参数、数据转换、循环转手的，以及传给会进入子流程或 Skill 系统提示词的参数，同样算。新增会带回或转手外部内容的节点时，要在这里标出来。
- 工作流里调用模型只走 `src/lib/workflow/server/usage.ts` 的 `callModel`：成功、失败、超时与取消都在 `WorkflowAiUsage` 记一行，不记提示词与回答，服务没返回的用量为空。各模型的输出上限与是否接受 `temperature` 集中在 `src/lib/ai/model-limits.ts`。
- 无人值守（定时、事件等）的运行失败时通知所有者（`src/lib/workflow/server/failure-notify.ts`），同一流程同一错误类别 1 小时内合并为一条；身份失效与停用触发由 `identity.ts` 通知。通知里只写错误类别，不写节点的错误明细。
- 给模型或外部接口用的工作流工具都走 `src/lib/workflow/server/tools/`，不要在入口里另写权限、遮蔽或加锁。摘要只取编号、类型、名称与连线，`JSON.stringify` 后不超过 12000 字符；新增节点类型时不要往摘要里加配置内容。唯一的例外是 OA 动作节点的 `module`：只有固定的几个值，不含用户填写的内容。`patchWorkflowDraft` 返回的 `restore` 含完整原草稿，只能留在服务端。
- AI 助手操作工作流的动作在 `src/lib/ai/actions/domains/workflow.ts`：修改本人独占（没有其他成员）的草稿为 L1，可撤销；新建草稿与修改有其他成员的草稿为 L2；送审与正式运行为 L3。目录里 `workflow` 域的动作（`WORKFLOW_TOOL_ACTIONS`）不进动作节点、复合计划，不能标 `unattendedL1`，以工作流的身份调用时网关拒绝，由 `tests/workflow/ai-tools-gateway.test.ts` 检查。
- 发布分两种，由 `publish-tier.ts` 的 `publishTier` 判断：流程只属于本人，且没有 HTTP、MCP、SQL、Skill、审批和未知节点，也没有写业务数据的 OA 动作（站内消息除外），子流程逐层满足同样条件时，免审直接生效，不建审批单，写审计 `workflow_version_exempt`；其余都要审批，原因逐条写进审批单。回滚到真人审批通过、内容与能力和运行身份都没变的版本也免审。新增节点类型默认必审。
- 收件箱的待办与角标只由 `src/lib/inbox/pending.ts` 计算：审批单、工作流卡片与 AI 卡片合成一份，同一件事只计一次。新的待办来源加在这里，不要另做角标。
- REST API（`src/app/api/workflow/**`，画布「AI 生成」的 `generate` 除外）只认浏览器登录态，写请求校验同源。路由只拼参数，一律经同目录 `_lib/rest.ts` 的 `handle` 调用动作网关，来源记为 `api`；不发会话消息，待拍板列在收件箱「待我处理」（`/inbox?filter=todo`），回执列在「已执行」，免确认策略不生效。草稿修订号就是 ETag，修改草稿必须带 `If-Match`。`Idempotency-Key` 换算成 `AiActionDraft` 的主键，按人区分，与草稿保存得一样久；新建必须带，其余写接口可选，不带就不去重；被拒绝的请求不占用键。预期错误经 `ToolDenied.detail` 带错误码，状态码对照在 `rest.ts` 的 `STATUS`。`/api/workflow/hooks` 留给 Webhook 触发，不要在 `[id]` 下占用。
- 聊天工具、REST API 与 Hermes MCP Server 三个入口的鉴权、免确认与拍板去处不同，权限、分级、遮蔽与审计相同，对照见 `docs/agents/ai-and-messages.md`。
- AI 节点有两种模式（`core/ai-mode.ts`）：没有 `mode` 时复用内置助手，`direct` 为直选模型服务，不带助手的提示词。能直选的是已启用的系统级服务与本人的个人服务，Hermes 除外；系统级服务要有 `ai:use`，或能管理系统级服务（`settings:ai`，含超级管理员），本人的个人服务不要求；选项、保存、送审与运行都用 `src/lib/workflow/server/model-providers.ts` 判断。草稿保留另一种模式填过的内容，送审时用 `currentModeOnly` 去掉。服务的地址与密钥不进选项、运行详情和错误。
- HTTP 节点默认把非 2xx 当作失败。配置里有 `statusBranches` 时改为走分支（`core/exits.ts` 的 `matchStatusBranch`，精确状态码优先于 `4xx`、`5xx`，其余走 `else`），运行不算失败，也就没有失败通知；写请求的 502、504 仍是 `outcome_unknown`。`simulation` 只在试运行生效。两项都可省略，省略时定义哈希与旧版相同。
- 草稿里的 Skill 节点可以用 `pin` 固定修订（`editor/skill-pin.ts`），没有时跟随最新；试运行与送审都按它。Skill 的「一键升级」（`connect/skills.ts` 的 `upgradeSkillInDrafts`）只把本人能编辑的草稿固定到最新修订，不改已发布版本，也不代为送审。
- 人工审批的超时从发起时算起，到期经 `withdrawApproval` 撤回审批单，同一事务里把节点的 `waitKind` 改为 `approval_timeout`，恢复时据此区分到期与本人撤回。走哪个出口统一由 `core/exits.ts` 判断。
- 等待节点（`src/lib/workflow/server/nodes/delay.ts`）的目标时刻开始时算定，存在 `waitRefId`，恢复时以它为准，不重新计时；最长 30 天，已过去的时刻按失败处理。时刻按 `Asia/Shanghai` 理解。
- 每次触发都在同一事务写一行 `WorkflowTriggerHistory`（`src/lib/workflow/server/triggers.ts`），保留 90 天，条件不成立的 7 天。运行身份看不到的任务不写，历史里也不记对象 id：能看流程的人不一定能看任务。
- 不可信的代码与 SQL 只能经 `sandbox/child.ts` 的 `runInChild` 在子进程里执行（入口在 `server/workers`）：环境变量清空，每个进程最多同时两个，超时、超内存或输出超限就强制结束。`workflow-sql` 不判断地址与文件路径能否访问，由调用方先查。新增入口时改 `scripts/sandbox-bundle.mjs`，两个打包脚本共用它；开发时由 Node 直接运行 `.ts`，需要 Node 22.6 以上。
- JS 节点（`src/lib/workflow/server/nodes/js.ts`）在 `workflow-js` 子进程里执行 `main(input)`，脚本时间从加载脚本起算，不含启动与排队。NaN、循环引用、函数这类 JSON 会悄悄改写的返回值直接报错。
- SQL 节点查 OA 自身库（`src/lib/workflow/server/nodes/sql.ts` 的 `runOaQuery`）不连真实数据库：只把 `sql/oa-tables.ts` 写明的 10 张表、写明的列、运行身份可见的行装进子进程的内存副本。新增 Prisma 模型时要在那里归类为开放或禁止；加表或加列等于扩大开放的数据，先由人确认，再同步 `tests/workflow/sql-oa.test.ts` 里的完整清单。单张表可见的行超过 10 万就拒绝；最坏情况（4 张表各 10 万行）约 7 秒、950 MB 内存，内存小的机器可设 `WORKFLOW_SQL_OA=off`。
- SQL 节点连外部库（`src/lib/workflow/server/nodes/sql-external.ts` 的 `runExternalQuery`）时，语句先过 `sql/statement.ts` 的 `validateExternalStatement`，再到子进程里执行；查询一律在只读事务里跑，写入只在审批通过的版本里执行，试运行只检查。写入发出后没有收到结果记为 `outcome_unknown`，不自动重试。保存或测试连接时用 `sql/external-target.ts` 检查地址与 SQLite 路径，不要另写一套。改动驱动部分后，用 `OA_TEST_POSTGRES`、`OA_TEST_MYSQL`、`OA_TEST_DB_CA`（写法见 `tests/workflow/sql-external.test.ts`）对真实数据库再跑一遍，CI 只跑模拟服务器。
- 入站 Webhook（`src/lib/workflow/server/webhooks.ts`，路由 `POST /api/workflow/hooks/<token>`）只靠签名鉴权：`X-OA-Timestamp` 为 Unix 秒，偏差超过 5 分钟拒绝；`X-OA-Signature` 为 `sha256=` 加 HMAC-SHA256（密钥，`<时间戳>.<原始请求体>`）的十六进制。带投递编号（`Idempotency-Key` 或 `X-OA-Delivery`，同时有时取前者）时签 `<时间戳>.<编号>.<原始请求体>`，重试用同一编号、新的时间戳重新签名，只会运行一次；没带编号时，内容相同且在同一秒内的两次请求算同一次。请求体是 JSON 对象，按开始节点声明的字段取值。成功返回 202 与 `runId`，由执行器异步运行。内部原因（如运行身份失效）只写进触发历史，不返回给调用方；密钥明文只在创建与轮换时返回一次。在流程编辑页的「触发」抽屉里管理，权限与触发器相同；对外地址取 `OA_PUBLIC_BASE_URL`，没设时用当前访问的地址。
- 子流程（`src/lib/workflow/server/nodes/subflow.ts`、`src/lib/workflow/server/subflow-guard.ts`）是另一次运行，用 `parentRunId`、`parentNodeRunId`（唯一）、`rootRunId` 关联。始终用父流程的运行身份，并要求它能运行子流程；正式运行只用送审时锁定的版本。AI 调用与节点执行同时计入最外层运行，上限按它算；层数与事件触发共用 `chainDepth`，最多 3 层。有人在场的父运行，子运行的 `triggerKind` 也是 `MANUAL`，写操作仍由本人拍板。子运行失败由父运行通知，不停用子流程。新增会引用流程或改变版本的入口时，要调用 `assertSubflowsAllowed`，并在写过一次的事务里调用。生效、审批中或没结束的运行引用着的流程不能停用、归档，草稿的引用不算。
- 未通过的节点在库里也是 `SUCCEEDED`，靠输出里的 `$rejected` 区分，清理过期输出时会留下这个标记。

运维：

- 数据库都是纯增量迁移：`0042` 核心表、`0043` 连接 / MCP / Skill、`0044` 触发器与事件、`0045` 导航「更多」的个人设置、`0046` AI 用量、`0047` 触发历史与触发器的事件类型、条件、固定输入（可空列；`eventType` 为空的旧触发器仍按 `configJson` 匹配）、`0048` 外部数据库、`0049` 入站 Webhook、`0050` 子流程的父运行与最外层运行。另给 `AiActionDraft` 加一个可空列 `workflowNodeRunId`，不改写已有数据。
- **先停再查**：设 `AI_WORKFLOW_RUNNER=off` 并重启实时服务，触发、运行和定时维护都停，排队的运行留在库里，恢复后继续；停机期间错过的定时触发不补跑；页面仍可查看。只想停一条流程就在列表里停用它。只停某类节点就设 `WORKFLOW_JS`、`WORKFLOW_SQL_OA` 或 `WORKFLOW_SQL_EXTERNAL` 为 `off`，并重启 Web 与实时服务，用到它们的流程不能送审，运行停在那一步并失败。只停 Webhook 触发就设 `WORKFLOW_HOOKS=off` 并重启 Web 服务；仅设 `AI_WORKFLOW_RUNNER=off` 时 Webhook 仍会接收并排队。
- **旧版停用过的实例**：`AppSetting` 里 `workflow` 的停用记录不再起作用，但保留不删，回退到旧版时仍是停用。执行器首次发现它时停用全部触发器，取消由触发器排下、还没结束的运行，并通知超级管理员（`pauseAfterLegacyDisable`）；处理过的记在 `workflow:legacy-disable-handled`，不会重复。手动发起、还没结束的运行会继续执行。
- **回退版本**：先设 `AI_WORKFLOW_RUNNER=off` 停下执行器，再换回旧版本。迁移不用撤销，旧版本不读这些表和列，**设了条件的事件触发器在旧版本里会不看条件、每次都触发**，回退前先停用它们。旧版本也不认识 `js`、`sql`、`delay`、`subflow` 节点，以及 OA 动作节点的 `module` 字段：流程里只要有一个，整份定义都读不出来，打不开也不能运行。用下面的 SQL 找出含有它们的流程（`types` 列写明是哪一种，`action:crm` 表示带 `module` 的 OA 动作节点），停用并取消没结束的运行；不要手动删表，重新升级后数据还在。升级前的自动备份在 `backups/`，只有要放弃升级后的全部数据时才用它恢复。

  ```sql
  WITH d(workflowId, place, definition) AS (
    SELECT id, '草稿', draftJson FROM "Workflow"
    UNION ALL
    SELECT v.workflowId, CASE v.status WHEN 'PENDING' THEN '审批中 v' ELSE '已发布 v' END || v.version, v.definitionJson
      FROM "WorkflowVersion" v JOIN "Workflow" w ON w.id = v.workflowId WHERE v.id = w.publishedVersionId OR v.status = 'PENDING'
    UNION ALL
    SELECT workflowId, '没结束的运行 ' || id, definitionJson FROM "WorkflowRun" WHERE status IN ('QUEUED', 'RUNNING', 'WAITING')
  )
  SELECT w.id, w.name, w.enabled, d.place, group_concat(DISTINCT json_extract(n.value, '$.type') || coalesce(':' || json_extract(n.value, '$.config.module'), '')) AS types
  FROM d JOIN "Workflow" w ON w.id = d.workflowId, json_each(d.definition, '$.nodes') n
  WHERE json_extract(n.value, '$.type') IN ('js', 'sql', 'delay', 'subflow')
     OR (json_extract(n.value, '$.type') = 'action' AND json_extract(n.value, '$.config.module') IS NOT NULL)
  GROUP BY w.id, d.place ORDER BY w.name, d.place;
  ```

- 清理过期的节点输入输出：先看日志里报告的条数，再设 `AI_WORKFLOW_RETENTION=purge`，见下面的环境变量表。
- `pnpm typecheck` 与两个打包脚本（`docker:bundle-server`、`desktop:bundle-server`）自带 4 GB 堆上限，不用手动设 `NODE_OPTIONS`；自己设了 `--max-old-space-size` 时，打包脚本以你的为准（`scripts/build-heap.mjs`）。

## 日历同步

- 代码在 `src/lib/calendar/`：`ics.ts` 与 `recurrence.ts` 处理格式；`caldav-server.ts` + `phone.ts` 是手机一侧（OA 作服务端）；`adapters/` + `sync-engine.ts` + `sync-apply.ts` 是 QQ、网易等外部账户一侧（OA 作客户端）。二期的 Google、Outlook、飞书、钉钉各实现一个 `CalendarAdapter`，在 `adapters/index.ts` 登记。
- 读日程一律用 `myEventsWhere`（`visibility.ts`）：删除日程是软删除，漏掉 `deletedAt` 会让已取消的日程重新出现。改日程一律经 `calendar-service.ts`，它负责版本号、写回队列和通知。
- 两边都改过时留最后修改的一边，并记一条冲突；手机带旧版本号且没有可信修改时间时返回 `412`。时间相同时取 OA。
- `sourceAccountId` 不为空的日程是本人从手机或外部账户带进来的，超级管理员也不能查看或修改；外部账户里的日程不能添加 OA 参会人。原始 ICS 里有参会人的日程不算本人独占，AI 修改时免确认不生效（`own-target.ts`）。
- 参会人在手机或外部日历里删除别人的会议，只算本人拒绝。移除外部账户时，OA 里导入的日程软删除，对方日历不动。
- 保留时间：映射墓碑和同步记录 90 天，已删除的日程 180 天（`cleanupCalendar`，每天一次）。
- 表在迁移 `0051`，手写的纯增量 SQL：`CalendarEvent` 只加可空列或带默认值的列，并回填 `uid` 与 `updatedAt`。Prisma 自动生成的差异会重建 `CalendarEvent`，以后改这张表也要手写。`sourceAccountId` 因此没有外键。
- 本地调试 CalDAV 直接连 `1236`：`curl -X PROPFIND -H 'Depth: 1' -u 'admin@demo.com:<同步密码>' http://127.0.0.1:1236/caldav/calendars/me/`。`next dev` 的 3000 端口不转发 `/caldav`，手机联调要用一体包（网关）或自己架反代。
- 测试在 `tests/calendar/`，外部服务用 `fake-caldav.ts` 模拟。QQ 与网易的真实行为要用真账号核对。

## IM / 实时架构

写入路径：Server Action（`runAction` 包 `withRealtimeBuffer`）→ 事务内 `queueEvent` 暂存事件 → 事务提交后 `flush()` → `publish()` → 实时服务 → 在线客户端。数据库是唯一事实源；客户端断线后按 `seq` 重新拉取补齐，事件只做「刷新提示」。

- `src/lib/realtime/buffer.ts`：AsyncLocalStorage 事件缓冲。不在缓冲上下文（种子脚本、离线任务）中 `queueEvent` 静默丢弃。
- `src/lib/realtime/publish.ts`：配置了 `REDIS_URL` 走 Redis 频道 `rt:events`（多实例），否则 POST `${REALTIME_INTERNAL_URL}/publish`（`rt-publish` 作用域令牌）。1.5s 超时、失败仅记日志不抛出。
- `server/realtime.ts`：`ws` 实时服务。`?token=` 连接（`rt` 作用域，`GET /api/realtime-token` 签发）；30s 心跳；typing 转发（校验会话成员，成员表缓存 60s）；presence 广播 + `presence.snapshot`；HTTP `POST /publish`、`GET /health`。配置 `REDIS_URL` 时通过 `rt:events`、`rt:presence`、`rt:instances` 与 `rt:online:<instanceId>` 实现跨实例事件、输入状态与在线状态同步。
- `server/collab.ts`：Hocuspocus 协同服务。配置 `REDIS_URL` 时自动挂载 `@hocuspocus/extension-redis`（前缀 `oa-docs`），支持多实例 Yjs 文档同步与分布式写锁；`GET /health` 返回 `redis` 状态。
- 令牌：`src/lib/auth/token.ts` 的 `signScopedToken/verifyScopedToken`，作用域 `collab`（文档协同）/ `rt`（实时通道）/ `rt-publish`（服务端投递）。带 scope 的令牌**不能**当会话 Cookie 用（`verifySessionToken` 会拒绝）。
- IM 代码在 `src/lib/im/`：`service.ts`（会话/消息/附件/分享/编辑/表态/话题/已读回执写路径，seq 由 `lastSeq increment` 原子分配）、`queries.ts`（DTO、上下文定位 `?around=`、话题拉取、会话内搜索与已读明细查询）、`content.ts`（Tiptap 消息校验 + 链接/提及提取）、`cards.ts`（审批卡片与刷新）、`refs.ts`（按查看者权限解析业务引用，含日程 `event`）、`biz.ts`（项目/客户/商机/会议业务群绑定与日程同步，`directKey = "biz:<bizType>:<bizId>"`）、`desktop-notify.ts`（PWA Service Worker 注册与浏览器桌面通知）、`bots.ts`/`biz-meta.ts`/`types.ts`（客户端可引用的常量与类型）。
- 深度沟通交互（P3）：
  - 表情回应（`MessageReaction`）与消息编辑（本人文本消息 24h 内可编辑，重解析 `@提及` 与业务链接并推送 `message.updated`）。
  - 话题回复（`Message.threadRootId` / `threadCount` / `threadLastAt`）：主消息流只展示顶级消息，右侧 `ThreadDrawer` 展示根消息与回复列表（`GET /api/im/conversations/[id]/threads/[rootId]`）。
  - 已读回执：`markRead` 对单聊/群聊全成员广播 `read` 事件，单聊显示「已读/未读」，群聊显示「X人已读/全部已读」并可通过 `GET /api/im/conversations/[id]/receipts?seq=<n>` 查看已读/未读名单。
  - 消息搜索：会话内右侧 `SearchDrawer`（`GET /api/im/conversations/[id]/search`，支持关键词、图片/文件/链接类型、发送人筛选与 `?around=<seq>` 上下文跳转高亮），以及全局命令面板（`Cmd/Ctrl + K`，`/api/search`）中的「聊天消息」分组。
  - PWA 与桌面通知：`src/app/manifest.ts` + `public/sw.js` + `public/icon.svg`，会话列表顶部可开关浏览器桌面通知（仅在页面切后台或非当前激活会话且未免打扰/被 @ 时触发）。
- 附件与可插拔存储：`src/lib/storage/` 提供 `StorageDriver` 接口，默认 `LocalStorageDriver`（`data/uploads`），也支持免额外依赖的 AWS SigV4 `S3StorageDriver`。上传走 `POST /api/im/upload`（会话成员校验、大小限制、图片魔数校验并禁止 SVG 内联），下载/预览走 `GET /api/im/files/[id]`（`X-Content-Type-Options: nosniff`）：上传者始终打得开自己的文件，其他会话成员要看得到一条带着它的消息（`canViewChatAttachment`），所以私密支线里的附件只有看得到支线的人能打开。
- 分享到会话：`GET /api/im/share-targets` 与 `ShareToChatButton` 支持将文档、审批、项目等直接分享到会话，消息内仅保存业务引用与用户附言，由 `RefPreviewCard` 按查看者权限动态解析，避免标题越权泄露。
- P4 音视频通话与会议
  - `CallSession` 保存语音/视频通话的 `RINGING`、`ACTIVE`、`ENDED` 状态。`call-service.ts` 处理状态流转、过期通话和开始/结束系统消息。
  - 内置客户端使用 WebRTC Mesh 支持语音、视频、屏幕共享和旁听。通话可最小化后跨页继续，也可从日程详情发起。信令复用实时 WebSocket，配置 Redis 时跨实例共享参会人状态。
  - `ICE_SERVERS` 配置 WebRTC 使用的 STUN/TURN。配置 LiveKit 后，扩展客户端可通过 `GET /api/im/calls/[id]/token?provider=livekit` 获取 SFU 令牌。
- P4 桌面客户端
  - `desktop/` 中的 Tauri v2 桌面壳支持系统托盘、单实例、原生通知和未读数同步。桌面命令限于已连接的工作空间。
  - 根目录执行 `pnpm install` 后可运行 `pnpm desktop:dev`、`pnpm desktop:check` 和 `pnpm desktop:build`。前置依赖见 `desktop/README.md`。
- 手机后台推送（M2，`src/lib/push/`）：`im/service.ts` 写消息后 `queueMessagePush` 按 `rules.ts` 算出每个接收人的提醒（本人、机器人账号不提醒；免打扰只在 @ 时提醒；渠道 `dm` / `group` / `mention` / `system`），标记已读或本人发言时 `queuePushClear`；事务提交后由 `PUSH_DRIVERS` 选择的驱动投递（默认 `realtime`：并入同一批实时事件发 `push.notify` / `push.clear`；目前只有这一个驱动）。实时连接用 `?client=web|app|bg` 区分：`push.*` 只发给 `app`（App 内页面）和 `bg`（App 后台服务），`bg` 不计入在线状态、也不接收其他事件；`web` 连接上报 `activity`，用户 3 分钟内在电脑上操作过时 `push.notify` 带 `silent: true`（该判断只看本实例的连接）。断线补拉：`GET /api/push/missed?since=`（`missed.ts`）。详见 `docs/mobile/M2-report.md`。
- `notify()` 除写 Notification 表外，还会派发 `notification.new` 并向对应机器人会话投递卡片；审批状态变化时 `approval.ts` 末尾调用 `refreshApprovalCards` 刷新所有相关卡片。
- Webhook 机器人运行配置（`payload.metadata = { agent, model, effort }`）的选项来自同机 Orca：
  - `GET /api/im/webhooks/orca-catalog`（需登录，`?refresh=1` 强制刷新，服务端缓存 60s）合并 `orca agent installed --json` 与 Orca 模型目录 `agent-model-catalog.db`（`src/lib/im/orca-catalog.ts`）。模型目录以 better-sqlite3 只读打开（不用 `immutable`，数据主要在 `-wal` 中），只读打开失败时复制主库与 `-wal` 到临时目录读取；CLI / 目录缺失或格式变化时降级为静态预设并返回 `warnings`。
  - OA 部署在 NAS / 容器中时，运行 Orca 的电脑执行 `scripts/orca/sync-catalog.mjs`（`pnpm orca:sync-catalog`）把目录推送到 `POST /api/im/webhooks/orca-catalog/sync`，存为 `OrcaCatalogSnapshot`；读取优先级为本机 Orca → 已同步快照 → 预设，并合并 `OrcaCustomModel` 自定义模型（`src/lib/im/orca-catalog-sync.ts`）。`ORCA_CATALOG_LOCAL=off` 关闭本机探测。详见 `docs/orca-catalog-sync.md`。
  - 路径覆盖：`ORCA_MODEL_CATALOG_PATH`（目录文件）、`ORCA_USER_DATA_DIR`（Orca userData 目录）、`ORCA_CLI_PATH`（CLI 可执行文件）。
  - `effort` 只校验格式（小写标识，如 `max` / `minimal` / `ultra`），具体档位以模型目录声明为准；保存的历史值即使不在当前目录中也原样回显与发送。
  - 基座图标为 Orca 客户端原版：`pnpm orca:icons [Orca resources 目录]` 只读解析安装包，生成 `src/components/im/orca-agent-icons.generated.ts`（矢量）与 `public/agent-icons/*.png`（位图），Orca 升级后重新运行即可。深色主题通过根元素 `.dark` / `data-theme="dark"` 启用（`globals.css` 的 `dark` 变体）。
- 补 IM 演示数据：`pnpm db:seed:im`（幂等）：无群聊时建群/单聊，并为还没有机器人会话的用户按历史通知回填卡片。

### 端口与环境变量

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `REALTIME_PORT` | `1235` | 实时服务端口 |
| `NEXT_PUBLIC_REALTIME_URL` | `ws://localhost:1235` | 客户端连接地址 |
| `REALTIME_INTERNAL_URL` | `http://localhost:1235` | 服务端 /publish 入口 |
| `REDIS_URL` | 未设置 | 设置后启用实时总线、跨实例在线状态与 Hocuspocus Redis 协同扩展 |
| `COLLAB_PORT` / `NEXT_PUBLIC_COLLAB_URL` | `1234` | 文档协同 Hocuspocus |
| `STORAGE_DRIVER` | `local` | 附件存储驱动：`local` 或 `s3` |
| `STORAGE_LOCAL_DIR` | `./data/uploads` | 本地附件存储目录（`STORAGE_DRIVER=local`） |
| `S3_BUCKET` / `S3_REGION` / `S3_ENDPOINT` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` / `S3_FORCE_PATH_STYLE` | 未设置 | S3 兼容对象存储配置（`STORAGE_DRIVER=s3`） |
| `ICE_SERVERS` | Google 公共 STUN | 自定义 WebRTC STUN/TURN 列表（JSON 数组） |
| `LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | 未设置 | 配置后可通过通话令牌接口显式申请 LiveKit SFU JWT |
| `PUSH_DRIVERS` | `realtime` | 手机推送驱动，逗号分隔；目前只实现了 `realtime`，未知名称告警并忽略 |
| `AI_WORKFLOW_RUNNER` | 开启 | 设为 `off` 时实时服务不启动工作流执行器，触发、运行与下面的定时维护都停 |
| `WORKFLOW_HOOKS` | 开启 | 设为 `off` 时工作流的入站 Webhook 一律返回 503，其他触发不受影响 |
| `AI_WORKFLOW_RETENTION` | 只统计 | 节点输入输出保留 30 天。默认只在日志里报告过期的条数；设为 `purge` 才真正清空，清空后无法恢复。运行与节点的元数据不删除（`src/lib/workflow/server/retention.ts`） |
| `WORKFLOW_JS` | 开启 | 设为 `off` 时工作流的 JS 脚本节点不能执行，节点报「已停用」，其他节点不受影响 |
| `WORKFLOW_SQL_OA` | 开启 | 设为 `off` 时工作流的 SQL 节点不能查询 OA 自身库，节点报「已停用」，其他节点不受影响 |
| `WORKFLOW_SQL_EXTERNAL` | 开启 | 设为 `off` 时工作流的 SQL 节点不能连接外部数据库，节点报「已停用」，其他节点不受影响 |
| `CALDAV_PORT` | `1236` | CalDAV 服务端口，只监听 `127.0.0.1`；一体包里由网关分配随机端口 |
| `CALENDAR_SYNC` | 开启 | 设为 `off` 时实时服务不再定时拉取和写回外部日历，也不清理过期的同步记录；手机 CalDAV 与页面上的「立即同步」不受影响 |
| `CALENDAR_ALLOWED_HOSTS` | 未设置 | 允许用户连接的内网 CalDAV 主机，逗号分隔，写法同 `WEBHOOK_ALLOWED_HOSTS`；只有这里的主机可以是内网地址或用 http。云元数据与链路本地地址始终拦截 |
| `OA_UPDATE_*` / `OA_UPDATER_*` / `OA_IMAGE_*` | 未设置 | 新版本检查、一键更新与镜像构建信息（`src/lib/update/`，配置见 `docs/NAS_DEPLOY.md` 7.5）。后台检查只在带 `OA_IMAGE_COMMIT` 的生产镜像里默认开启，由 `src/instrumentation.ts` 启动 |

`docker-compose.yml` 提供可选的 `redis:7` 与 `postgres:16`（默认开发不需要启动）。

### 多实例与迁移说明

- 多实例：所有实例共享同一 `REDIS_URL` 即可互通业务事件、跨实例 typing、跨实例在线状态（`rt:presence` + `rt:online:<instanceId>` 60s TTL 心跳）以及 Hocuspocus 文档实时协同（`@hocuspocus/extension-redis`）。附件在多实例部署时请切换为 `STORAGE_DRIVER=s3`（或共享持久化卷）。
- 迁移 PostgreSQL：改 `schema.prisma` 的 `provider` 为 `postgresql`；`@prisma/adapter-better-sqlite3` 换成 `@prisma/adapter-pg`，`db.ts` 按 `DATABASE_URL` 选适配器；种子里的 `PRAGMA journal_mode` 仅限 SQLite（改为按 provider 跳过）；全库约 60 处 `contains` 查询需要一个大小写不敏感的辅助函数（SQLite 无 `mode: "insensitive"`，PG 有）。

### 事件类型（服务端 → 客户端）

`message.new` / `message.updated` / `conversation.updated` / `conversation.removed` / `read` / `notification.new` / `typing` / `presence` / `presence.snapshot` / `call.invite` / `call.updated` / `call.ended` / `call.peers` / `call.join-rejected` / `call.peer-joined` / `call.peer-left` / `call.peer-media` / `call.signal`，以及只发给手机连接的 `push.hello` / `push.notify` / `push.clear`（`src/lib/push/types.ts`）。主要载荷定义见 `src/lib/im/types.ts`。

## Orca v5 Phase 2（#99）

前提与 Phase 1 相同：每个 Orca 节点、Bot 严格归属添加人；只有 Bot 所有者（`OrcaBot.ownerUserId`）和显式 `OrcaBotGrant` 被授权人能看到、使用它。超级管理员、`orca:admin`、同项目的其他管理者与成员都没有旁路：对他们来说该 Bot 不存在（403 / 404 + 一条 `denied` 审计，0 写入，0 实时事件）。

### 移除已撤销节点记录（#97 对齐）

`removeRevokedBridgeNode` 只允许节点接入人本人（`createdById`）移除自己已撤销的节点。他人节点、无主节点与不存在的 id 返回同一个 404；写锁内用重新加载的操作人复查账号状态、插件开关、`orca:view`、所有权与撤销状态。移除时真实实例不清行，而是同时清空 `nodeId/legacyHostId` 并打下 `authority: "removed"` 墓碑；共享节点解析与查看者投影把它视作 stale（不脱管复活、不进总览 / 项目 / 派单检出 /用量）。只有同一 `installationId` 在新节点上重新配对并上报心跳时才重新绑定为 `authority: "bridge"`，其他任何路径不得把墓碑翻回。升级前的旧版移除只清空了 `nodeId/legacyHostId`、没有改 authority：`isInstanceTombstone`（`src/lib/orca/v3/session-link.ts`）把「`authority: "bridge"` 且 `nodeId` 与 `legacyHostId` 皆空」的历史行同样判为墓碑（受管 bridge 实例必带 `nodeId`），`peer_view` 等非 bridge 权威不受影响，同样只有同一 `installationId` 重新配对才恢复。

它的 Bot 在同一事务里退出所有非原生群（`cascadeNodeRemovedGroups`），刷新事件只发给群里看得到它的人；原生群按席位收敛。虚拟用户的 `User` 行停用但不删，历史消息和任务评论还引用它，所以认虚拟用户一律用 `ORCA_VIRTUAL_USER_WHERE`：映射没了也能从邮箱认出来，修复前留下的成员行不用迁移，成员列表、成员数、回执和退群人数都不算它。和它的单聊对所有人（含所有者）隐藏；单聊的成员行特意留着，门控靠它认出对端。它的私密支线从此没人看得到，里面的附件只有上传者自己还打得开。它公开说过的话保留正文，发送人显示为「Orca Bot」，修复前群主把残留的它移出群聊时留下的系统消息也换掉名字（`maskRemovedOrcaBots`），用它的名字搜不出这些消息；原生群的历史只有所有者看得到，名字不动。

### Bridge 3.6.0

- 主机目录：`instance.agents[]` 只上传 `id / name / isDefault / models[]`，模型只上传 `id / label / isDefault / efforts / defaultEffort`。id 不符合白名单或命中敏感形态的基座、模型、档位整条丢弃；`description` 与 CLI 返回的其他字段不出本机；显式 `name/label` 不符合标签白名单或命中敏感形态时丢弃对应基座 / 模型 / 档位（不再退回 id）。`isSensitiveCatalogText` 与 OA 端 `isSensitiveBotCatalogText` 逐条同规：脱敏后变化、token/secret/password/api-key 等关键词、账号型 `@`、Windows/POSIX 路径或敏感目录段、以及 20 位以上字母数字混合 token 形态一律拒绝。`buildV3Payload` 序列化前再净化一次；OA ingest 入库与 `parseBotModelCatalog` / `parseHostAgentsJson` 读取侧也执行同一零容忍过滤。IM 模型目录的同步快照（`src/lib/im/orca-catalog-sync.ts`）同规：`saveSnapshot` 写入、`loadSnapshots` / `listSnapshotSummaries` 读取（含旧版 Bridge 已入库的历史快照）与 `GET /api/im/webhooks/orca-catalog` 出口（`sanitizeOrcaCatalog`）都按 `isSensitiveBotCatalogText` 整条丢弃基座 / 模型 / 档位，描述与当前配置敏感时清空，默认基座只认留下的基座，基座数 / 模型数 / 自定义模型数按净化后的目录重算（不再沿用库内计数）；手动维护的自定义模型命中敏感形态时拒绝保存。R3：设置 › 我的机器人页只下发 `loadOrcaCatalogSettings` 产出的净化 DTO（普通 `webhook:use` 成员与管理员同一份）——`listCustomModels` 读取侧同规过滤存量自定义模型（基座 / 模型 ID / 显示名称敏感整条隐藏，敏感档位逐个丢弃、敏感默认档位清空），快照行只给不透明快照 id 与脱敏主机展示值（敏感主机名为 null，界面显示「主机名已隐藏」），删除按快照 id（`deleteSnapshotById`），页面计数即净化后的条数；被隐藏的存量自定义模型只对管理员给出不透明 id 以便清理。手动保存（`customModelSchema` + `upsertCustomModel`）同样拒绝命中敏感规则的档位值与默认档位。
- Bot 当前配置：`bots[].model` / `bots[].effort` 取自 `orca bot list`，没有时读 `bot.json` 的这两个键；读不到就不带该键（服务端保留已有值）。
- 能力探测：`instance.capabilities.botSetModel = { supported, options }` 来自 `orca agent-context --json` 里 `["bot","set"]` 命令及其参数。本机 Orca 1.4.294 没有 `orca bot set`，探测结果为 `supported: false`。
- `bot.set_model` 指令：负载只有 `botId / orcaBotId / agent / model / effort`。桥端严格校验字符集（禁止以 `-` 开头、控制字符、空白、shell 元字符，非字符串直接拒绝），按 `orcaBotId` 在本机 `orca bot list` 里解析 Bot（argv 只用本机名称），再对照本机目录复核基座 / 模型 / 档位，最后以参数数组执行 `orca bot set --bot <name> --agent <agent> [--model <model>] [--effort <effort>]`。CLI 不支持时以「当前主机的 Orca CLI 不支持 bot set」失败，OA 侧配置不变。执行成功后桥端复读 `bot list`（`bot list` 没有该键时才只从 `bot.json` 补 `model/effort`），并严格返回契约回执 `{status: "applied"|"mismatch"|"unverified", verified, orcaBotId, requested, observed, applied}`：只有复读明确给出的字段才算已验证（非空白字符串，或显式 `null` / 长度为 0 的空串 `""` = 确认为空 / 默认），键缺失、值不可读或纯空白字符串（`" "`、`"\t"` 等，R3）一律 `unverified`，绝不把「读不到」当成 `null` 去比对；`applied` 必须 verified，且完整显式的 observed 与 requested、applied 逐字段一致；复读不一致是 `mismatch`，无法确认是 `unverified`，三者都不抛指令执行异常。

### Bridge 3.7.0 与 Orca 原生群组的生命周期

席位指一只 Bot 在 Orca 群组里的会话（id 以 `bot-group-member-` 开头），对应一行 `OrcaNativeGroupMember`。群组删除或 Bot 移出后，席位会话仍一直列在 `orca bot chats --all` 里，只是变成 `closed: true, reason: "ended"`。

- 载荷：`inventory` 的 `complete` 多了 `sessions` 和 `groups`。`sessions` 为 true 需要：`bot list` 和每个本机 Bot 的 `bot chats` 都成功并带 `chats`；没有「`bot list` 说有开着的会话、这里却一条都没有」的 Bot（Orca 的会话宿主没起来时，CLI 照样返回成功和空列表）；没有 Orca 核实不了的席位（`reason` 不是 `ended`）；`worktree ps` 成功且没有截断。`groups` 为 true 还要求每个开着的席位都进了 `groups[]`。
- 关闭的席位照常作为会话上传，但不算群成员：Bridge 不再把它归进 `groups[]`，服务端也忽略旧版 Bridge 归进来的。
- 群里有哪些 Bot 以席位为准，不看 `ConversationMember`。一个席位都没有就是「已失效」。失效由席位推出，没有单独的字段，所以级联删除不会漏标，升级前的孤儿群不用迁移，重新上报后自动恢复。
- 撤席位只有两处：完整盘点（`inventory`、`complete.groups === true`、带 `groups`）撤掉上报的那台机器上没再出现的席位；移除节点记录撤掉该节点的席位。吊销节点、`activity` 层、没采集全的盘点和旧版 Bridge 都不撤。
- 上报的群组先按「所有者 + `groupKey`」找群聊。找不到时，如果它的席位已经在某个群聊里，而那个群聊的席位又全在这台机器上，就是同一个群改了名，沿用原来的群聊。只有完整盘点会改写 `groupKey`。
- 删除：`/messages` 的「删除此群聊」走 `deleteStaleOrcaNativeGroup`。只有所有者能删，会话、成员和消息一起删除；还有席位时返回 409 `native_group_active`。其他人（含超管）得到和群聊不存在时一样的 404，另记一条不含群名的 `denied` 审计。

### Bridge 3.7.1 起的发信身份

- `orca orchestration send` 依次从注入的 Orca 会话（`ORCA_AGENT_SESSION_ID`）、`--from`、`ORCA_TERMINAL_HANDLE` 取发件人，都没有就报 `no_active_sender_terminal`。插件后台进程不在任何会话或终端里，所以桥接器一律以自有署名 `--from oa-orca-bridge` 发信。它不是窗格句柄，不会借用别人的收件箱。
- 从 Orca 聊天或终端里手动启动时会继承到会话身份，与自有署名冲突（`consumer_fenced`），发信的子进程因此去掉这些环境变量（`childEnvFor`）。发信只走 `orchestrationSendArgs`，不要另拼参数。
- 等答复（3.7.2 起只有 `session.send_message` 还等）：`--full` 回执的 `message.to_handle` 是新话题的会话 id，`agent wait` 不认这类发信，桥接器改为轮询 `agent read`，不再 `working` 且有助手消息才算答完；超时按失败回写。会话 id 写进指令检查点，重领时接着等原话题。
- `orca orchestration worker-start` 只接受绑定了 Run 的 Orca 会话或终端，自有署名会被拒绝。所以后台运行的插件能把规划、交付和会诊转交到 Orca 话题，不能启动开发 / QA Worker，会以明确原因失败。在 Orca 终端里运行桥接器时会保留终端身份给 `worker-start`，按 CLI 的规则应当可用，但还没有用真实派单验证过。

### Bridge 3.7.2：任务协同直接转交 Orca 话题

- `task.plan_requested`、`task.plan_feedback`、`task.deliver_requested`、`task.bot_consult` 只负责在 Orca 给 Bot 开一个话题，发送成功就完成指令：不等 Bot 回答，不解析 JSON。之后的方案、提问和拍板都在 Orca 话题里进行。
- 消息由 `composeTaskHandoffBody` 组装：标题 `[OA] <编号> <任务标题>`，正文以 `/grill-me ` 开头，末尾一行是任务编号、id 与链接。正文仍过 `sanitizeOrcaText`。
- 幂等：同一条指令重领时，本机检查点或服务端检查点里已有话题就直接回执，不再开第二个。「再发一轮」是新指令，会开新话题。
- 回执是 `{ handedOff, orcaSessionId, topicTitle, orcaBotId, session }`。`src/lib/orca/topic-handoff.ts` 判定回执：`handedOff` 为真或没有任何正文算转交；旧版 Bridge 带正文的回执照旧生成方案、评论或会诊报告。
- 运行状态 `HANDED_OFF` 的协同舱只留标题、Bot、仓库、话题标题与「打开话题」「再发一轮」，不写状态、不画流程条。它不算进行中：可以「再发一轮」、改派、移动项目；拖动任务状态不会自动再派单。话题信息存在运行的 `checkpointJson.handoff`，没有新增列。
- 会诊转交只记一条 `bot_consult` 事件，不改主流程状态；只为会诊建的运行（从没派过单）转为 `HANDED_OFF`。未绑定仓库的任务没有运行，话题经 `OrcaTaskLink` 关联。
- 隐私：话题存成 Bot 的私有会话，不自动共享到项目。标题、会话 id 与链接只经 `visibleTopicHandoff` 给出，看不到这只 Bot 的人（含超管）在协同舱里只看到标题、仓库、会诊记录与审计时间线，不留占位 Bot 名和空圆点。写任务动态、实时推送和通知时不要带话题标题。

### 单聊里切换基座 / 模型 / 思考强度

- 接口：`GET / POST /api/orca/bots/[id]/model`（`src/lib/orca/bot-model.ts`）。读取返回当前配置、挂起中的切换、最近一次失败、该 Bot 所在主机上报的目录与是否可切换（`host_unmanaged` / `node_unavailable` / `bridge_upgrade_required` / `cli_unsupported` / `catalog_empty`）。
- 写入在一个写锁事务里用重新加载的操作人复查：账号状态、插件、`orca:view`、Bot 所有权或授权、主机受管、Bridge ≥ 3.6.0、CLI 能力、所选值属于该主机目录。同一 Bot 同时只有一个挂起的切换（409 `model_switch_pending`）；与当前配置相同则不下发指令。
- 回执：OA 用 `parseBotSetModelReceipt` 严格解析桥端契约（旧版扁平 `{applied:true,…}` 一律非法）。只有 `status="applied"`、`verified=true`、`orcaBotId` 相同，且 `requested / observed / applied` 三组都三键齐全、与 OA 指令负载逐字段一致时，才把复读到的 observed 原子写入 `OrcaBot.agent / model / effort` 并记 `set_model` 审计（observed 为 null、缺字段或任一字段不一致都不是 applied）；`mismatch`、`unverified`、旧格式或任何不一致都按失败收尾，原配置不动。`orca.bot.model` 事件只发给所有者与被授权人。
- 前端：`BotModelSwitcher` 位于 `/messages` Orca Bot 单聊输入框工具栏，桌面三个下拉、手机一个合并芯片；接口 404 或收到 `orca.bot.revoked` 时立即消失。


### 审计列表的 Bot 可见性（R1）

- Bot 成员拉入 / 移出审计使用 `entityType="orca_project_bot_member"`、`entityId=botId`；`task_assignee` 与 Bot 更名留痕是内部实体，不进入设置 › 操作审计。
- 整条过滤，不做逐字遮挡（`src/lib/audit-view.ts` 的 `loadAuditListForViewer`）：涉及查看者无权 Bot 或已删除 Bot 的行由 `loadHiddenAuditRowIds`（`src/lib/orca/bot-identity.ts`）整条剔除，在搜索、总数、分页与类型 / 动作 / 操作人分面里都不出现；其余行原样展示。

### 项目成员里的 Orca Bot

- 存储：Bot 项目成员就是 `ProjectOrcaBot` 行，Bot 永远不会成为 `ProjectMember`（`createProject` / `addProjectMember` / 更换负责人都拒绝机器人账号）。因此成员列表、人数、项目群同步、文档空间成员等既有读取天然不含 Bot。
- 拉入 / 移出：`addProjectBotMember` / `removeProjectBotMember`（`src/lib/orca/project-bot-members.ts`，页面走 `addProjectBotMemberAction` / `removeProjectBotMemberAction`）。项目成员可以拉入自己能用（`use`）的 Bot，不要求项目已绑定仓库；移出限引入人、Bot 所有者或项目管理者。Bot 是绑定的 lead / 合并后接力 Bot，或仍有未结束的研发流程时不能移出（409）。
- 可见性：项目成员页的「Orca Bot 成员」、项目列表与项目头部的头像和人数、任务详情的成员字典，只对能访问该 Bot 的查看者包含它；其他人看到的人数不变。存储的 `ProjectOrcaBot.isPrimary` 只是排序输入，任何查看者投影都按「可见挂载中排序第一」重算 viewer-scoped isPrimary，因此隐藏主责 Bot 是否存在不会改变可见 Bot 的主责标记。项目成员页徽标人数为人类成员数 + 当前查看者可见 Bot 成员数。`orca.project.bots` 事件只发给在项目内的所有者 / 被授权人与操作人。

### 指派 Orca Bot 后自动接手

- 权限：改负责人仅项目管理者，改协作人仅任务负责人或项目管理者（Phase 1 规则）；把 Bot 设为负责人或新增为协作人还要求操作人拥有该 Bot 或被授权，并具备 `orca:dispatch`，Bot 已是该项目成员；项目可以没有绑定 Orca 仓库。涉及 Bot 的任务写入会先取写锁并重新加载操作人。
- 触发：Bot「新成为」负责人或「新被加入」协作人（创建或更新时）算一次转移。负责人转移会记录当时最新 `task_assignee` 审计 id 为 `assignmentVersion`；派单在事务前与写锁内都复核负责人 / 协作人和该版本，提交前又被改派则抛 409 `takeover_stale`（更新路径映射为 `skipped/stale`，不写 run、指令或 skipped 审计）。任务更新提交后，`runTaskWriteWithOrcaTakeover`（`src/lib/orca/task-takeover.ts`）按负责人优先的顺序调用 `dispatchTaskToOrca`：`PLAN_FIRST` + `WORKER_DIRECT` + 立即开始，即在 Orca 给 Bot 开话题，状态转为 `HANDED_OFF`（见「Bridge 3.7.2」）。创建路径使用 `runTaskCreateWithOrcaTakeover`：任务、TaskOrcaRun 与首轮 `task.plan_requested` 在同一事务内提交；除无就绪主机 / stale / 已有活跃流程外，任何权限、绑定或未知错误都回滚整个创建（denied 审计经延期存储保留）。协作 Bot 接手不改任务负责人（`TaskOrcaRun.takeoverRole = "collaborator"`，重试时保持）。
- 幂等：重复提交相同的负责人 / 协作人、修改其他字段都不是转移。任务已有未结束或已合并的流程（`QUEUED` … `MERGED`）时不重复派单，结果为 `already_active / run_active`。中止、失败、草稿或已转交 Orca（`HANDED_OFF`）状态下再次转移会开启新一轮；`retryOrcaRun` 照常可用。把 Bot 取消指派不会自动中止正在进行的流程。
- 环境不满足时的行为：
  - 项目未绑定仓库：指派照常成功，Bot 不派 Worker、不提 PR，直接转交到 Orca 话题（`task.deliver_requested`，`src/lib/orca/unbound-delivery.ts`）。
  - 主机离线：接手指令照常排队，节点上线后领取；长时间未领取时由 `notifyStaleOfflineCommands` 提醒。
  - 没有可用主机（检出被移除、节点停用或失管；`BOT_LED` 看主责 Bot 所在实例）：指派照常成功，接手结果为 `skipped / no_ready_host`，记一条 `takeover_skipped` 审计；创建路径同样保留已创建任务。未绑仓库的转交遇到主机失管 / 节点停用时相同。
  - 自动接手的 `PLAN_FIRST` 只投递到 Bot 自己的机器（`resolveDispatchHostSetup` 的 `requireBotHost`）：该机器没有仓库检出、绑定固定在别的主机或推送远端不匹配时为 `skipped / bot_host_no_checkout`，绝不改派；仅离线时照常排队。手动派单、直接开发与 `BOT_LED` 不受此限制。
  - 每次跳过另写一条 `entityType="task"` 的动态，只含原因、不含 Bot 名称与 id；任务多维表格的新建 / 更新接口以可选的 `orcaTakeover` 带回接手结果。
  - 提交后、接手前被撤销授权：指派保留，接手结果为 `denied`，不产生运行与指令。
- 三个创建对话框（项目任务、任务中心、消息转任务）不再创建后二次调用派单接口；同一次 server action 传客户端安全的 `orcaDispatch` 子集，由原子创建接管完成派单。前端统一用 `describeTakeoverOutcome` 根据 `dispatched / already_active / skipped / denied` 出提示，绝不静态声称「已创建并派单」。outcome 带实际首轮模式 `mode`（`PLAN_FIRST` 已排入规划队列、等待 Bridge 认领 / `DIRECT_DEVELOP` 已排队进入直接开发实施 / `BOT_LED` 交由主责 Bot 接手）与 `queued`，文案按模式、排队状态（主机离线时排队等上线）与上下文（`create`「任务已创建」/ `update`「任务已更新」，任务详情编辑指派走 update）生成。R3：outcome 另带 `targetBotName`——`dispatchTaskToOrca` 在写锁内复查操作人对实际交接目标（`BOT_LED` 为仓库策略的主责 Bot，可能不是表单所选的 Bot）的挂载与访问权后带回的最新名称（不可见为 `null`，显示中性占位）；`describeTakeoverOutcome` 以它为准，三个新建弹窗不再把表单所选 Bot 名传进文案。
- 附件与内联图片不再在创建之后补传（否则首条指令可能先于附件被 Bridge 认领）：对话框提交前先把本地附件（`scope=ATTACHMENT`）与描述里仍引用的 blob: 内联图片（`scope=INLINE`）上传到 `POST /api/pms/tasks/staged-uploads`，得到只对上传人本人有效、1 小时内可用的暂存令牌（文件写入 `$ATTACHMENT_DIR/task-files/<uuid>`，元数据写入 `task-staging/<uuid>.json`，无新增表），任一上传失败即中止提交（0 任务、0 派单）。R3：前端逐件上传（`src/lib/pms/task-staged-upload-client.ts`，每个请求一个文件，单件 ≤ 50 MiB，请求体连同 multipart 封装始终低于 Next proxy 的 60 MiB 请求体缓冲上限，多份大附件不会合批被截断），任一件失败即用 `DELETE /api/pms/tasks/staged-uploads` 撤回本次已暂存的本人令牌；上传端与创建端按 scope 共用同一组限额（`STAGED_TASK_UPLOAD_LIMITS`：普通附件 20、内联图片 50）。随后 `createTask` / `createTaskFromMessage` 携带令牌（项目任务与任务中心另带云文档 / 聊天文件 id），`attachStagedTaskMedia`（`src/lib/pms/task-staged-media.ts`，两条创建入口唯一的令牌校验入口）在创建任务的同一事务里校验令牌归属、时效、用途、文件完好且未被消费，挂接为 `TaskAttachment`，把描述里的 blob: 占位改写为正式附件地址，之后同一事务才入队首轮接手指令；任一令牌无效（含他人令牌，同形 404）整个创建回滚。R3：调用方提交的全部令牌（全部附件令牌与全部内联图片令牌，不论 blob: 占位是否还在描述里）先逐个完整判定，结构层不校验令牌格式；格式不合法、伪造 / 不存在、属于他人、已被消费（无论元数据是否残留、是否已过期）一律完全同形的 404，且 404 优先；只有本人、未被消费、文件完好但已过期的令牌才是 410；描述里已删掉的有效内联图片只校验不落库。提交后删除已消费令牌的元数据，未消费的暂存文件过期后由后续暂存顺手清理。
- 任务附件的浏览器端上传统一走 `src/lib/pms/task-upload-client.ts`（预检 + 一个请求一个文件的 XHR）；附件面板与评论框经 `useTaskUploadQueue` 排队（并发 3，可取消、重试，卸载或切换任务即中断），「添加资料」弹窗先选后确认。拖放用 `TaskFileDropZone`，弹窗要放在它外面，否则 Portal 冒泡会重复上传。同名文件在 `addTaskAttachment` 的写事务里按（任务，scope）自动加序号，只和 UPLOAD 比，以返回的 `fileName` 为准。
- 无权查看者：Bot 负责人显示为 Phase 1 的占位（`Orca Bot`），Bot 协作人在任何投影里都不存在；他们保存协作人列表时不会移除看不到的 Bot 协作人；按该虚拟用户 id 做任何筛选（含否定筛选）都与筛一个不存在的 id 结果相同。显式提交不可见 / 不存在 / 已停用 / 非 Orca 机器人的负责人或协作人时，创建与更新都在任何成员规则校验前以同一个 `PmsForbiddenError` 403 拒绝（负责人为「负责人不存在或已停用」，协作人为「有协作人不存在或已停用」），detail 不含 id，且恰好一条 `task/denied` 审计；可访问的 Orca 虚拟执行者仍继续走挂载 / 派单 / 绑定校验。

### Bridge 任务读写与事项同步

`src/app/api/orca/bridge/` 下的任务读写路由都以 `authenticateBridgeNode` 先认证，再以节点接入人身份操作；新端点要求 Orca 插件、PMS 应用与 `pms:view` 同时可用，成功与错误响应都是 `Cache-Control: no-store`，错误统一为 `{ error, code }`。写入走统一的 Bridge 任务写事务外壳：SQLite 立即写事务内复查节点、插件与最新权限；不可见目标与不存在同形 404，可见不可编辑 403，拒绝写入在事务外补一条不含标题 / 名称的 `task/denied` 审计。

- `GET /tasks`：任务列表只覆盖绑定 Orca 的项目；`status=OPEN` 展开为 `TODO,IN_PROGRESS,REVIEW`，可与其他状态组合并去重。
- `GET /tasks/[taskId]`：项目内与独立任务详情。隐藏 Orca Bot 负责人 / 评论作者对无权查看者投影为引入人并带 `aiAssisted`；无引入人时负责人为空、评论作者为通用占位。评论只返回最新 5 条（响应内按时间正序）、正文最多 500 字符。
- `PATCH /tasks/[taskId]/status`：严格请求体 `{status}`；同状态返回 `changed:false` 且不写审计。状态变更审计带 `（来源：Orca）`；`DONE` 设置 `completedAt`，离开 `DONE` 清空。
- `POST /tasks`：`projectId` 接受 OA 项目 id 或 code，不创建独立任务；`externalRef` 是 1-200 个不含空白字符的可打印 ASCII。相同 `externalRef` 再次创建返回 `200 {created:false}`，不新增、不修改。创建者就是报告人。
- `POST /tasks/[taskId]/comments`：作者为接入人；审计动作是 `commented`，文案 `添加了评论（来源：Orca）`。
- `POST /items/sync`：一次 1-100 条，按原顺序返回 `results`；每条独立事务，单条失败不影响其他条目。状态按大小写与空格 / `-` / `_` 等价归一：`Planned→TODO`、`In progress` / `Waiting→IN_PROGRESS`、`Needs you→REVIEW`、`Done→DONE`，其他状态为 `skipped/unsupported_status`。条目结果为 `created`（按 `projectId` 新建）、`linked`（按 `taskId` 关联既有任务，OA 标题与描述保留，仅状态可按新旧接管）、`updated`、`unchanged`、`oa_newer`、`skipped`、`failed`；`failed` 带 `code/error`。
- 同步溯源存在 `Task.ext` 的保留键 `orca` 下（`src/lib/orca/task-origin.ts`）：`linkedById`、`externalRef`、最近事项版本时间、两侧一致时的 `syncedAt`，以及标题 / 描述短散列和 Orca 状态；不加数据库字段，也不暴露到 pms.task Base 行 `properties`。`externalRef` 只在详情中返回给建立链接的人。查找同一 ref 时只承认「本人建立的链接」或「落在本次请求项目里的链接」，避免接走别人项目里的事项。
- 冲突规则：未来 `updatedAt` 按接收时刻钳制后参与版本与胜负比较，原始版本时间用于识别重放；同一或更旧版本不写审计、不 bump `task.updatedAt`。字段只在不同于最后一次从 Orca 见到的值时才算 Orca 侧变更；描述缺省或为空不参与清除。OA 自上次同步写入后未被触碰时直接应用候选字段；否则较新的 `item.updatedAt` 与 `task.updatedAt` 胜出。OA 胜出返回 `oa_newer` 并写一次 `sync_conflict` 审计（重放不重复）；字段级合并允许「OA 只改标题、Orca 只改状态」同时保留。
- 创建、评论与同步事项的标题 / 描述 / 评论正文先入 `sanitizeOrcaText`（密钥与宿主机路径），再按「接入人可用 Bot 对外全部隐藏」的旁观者视角替换私有 Bot 身份；`HiddenBotIdentity` 不覆盖 Orca 侧外部 `orcaBotId`，Bridge 文本净化会另行把它替换为同一占位符。长文本用 `clampRedactedBotIdentityText` 收敛到字段上限，标题净化后为空按 400 拒绝。

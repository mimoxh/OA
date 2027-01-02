---
name: oa-module-development
description: "Build a new OA business module, or add an entity (table, list, detail, actions) to an existing one: the registration checklist with real file pointers. Use when a change adds a Prisma model, a module key, a permission point, a nav entry, an audit entityType or an AI action."
---

# OA 新模块开发

以 CRM 为样板：页面 `src/app/(app)/crm/customers/page.tsx`，业务逻辑 `src/lib/crm/service.ts`。动手前读 `docs/DEVELOPMENT.md`（页面与 Server Action 写法、跨模块单据必须走的服务）；涉及界面再读 `docs/OA_DESIGN_SYSTEM.md`。

先定范围：

- **新增模块**（新的应用、新的 `<module>:view`）：走全部步骤。
- **给已有模块加业务对象**：跳过第 2 步；第 3 步只在多了权限点时做。

每步的「完成」成立后再进下一步。

## 1. 数据表与迁移

1. 在 `prisma/schema.prisma` 增加模型。只增不改：桌面版会用 SQL 升级用户已有的数据库，新列要么可空要么有默认值。按人划分的数据要有负责人或创建人字段，第 4 步靠它过滤。
2. `pnpm db:push` 更新本机库；`pnpm desktop:migration` 生成 `desktop/migrations` 下的 SQL，把文件名里的时间戳改成改动内容。
3. 在 `src/lib/workflow/sql/oa-tables.ts` 给每个新模型归类。默认归入 FORBIDDEN；放进 `OA_TABLES` 等于把这些列开放给工作流 SQL，由人确认。
4. 单据号用 `nextNo`，编码用 `nextCode`（`src/lib/sequence.ts`）；状态的中文名与颜色写在 `src/lib/labels.ts`。

完成：`tests/workflow/sql-oa.test.ts` 与 `tests/lint/desktop-migrations.test.ts` 通过，迁移 SQL 里没有删列、改列。

## 2. 登记模块

| 清单 | 文件 |
| --- | --- |
| 模块键与默认启停：`CORE_MODULES` | `src/lib/permissions.ts` |
| 依赖的其他应用：`APP_REQUIRES` | `src/lib/apps.ts` |
| 导航，命令面板与工作台也从这里取：`NAV_MODULES` | `src/lib/nav.ts` |
| 手机端模块首页的入口图标 | `src/components/mobile/module-entries.tsx` |
| 手机端返回层级 | `src/components/mobile/route-parent.ts` |

`src/app/(app)` 下的目录名与模块键相同，`layout.tsx` 里 `requirePermission("<module>:view")`。

完成：`tests/lint/module-registration.test.ts` 通过。有意不登记的，在该测试的豁免表里写原因。

## 3. 权限点

1. 在 `src/lib/permissions.ts` 的 `PERMISSION_GROUPS` 增加 `<module>:view` 与动作权限。动作按业务职责拆，常见的是 `write`（新建、编辑）与 `manage`（删除、管理，标 `danger`）；同模块任一动作自动带上 `view`。旧的 `<module>:edit` 只为兼容老角色保留。
2. 敏感字段（成本、薪资、联系方式）单独设权限点，参照 `erp:cost_view`。
3. 在 `src/lib/setup/defaults.ts` 的 `ROLE_TEMPLATES` 里决定哪些岗位默认拥有。它只用于新安装；已有的角色由管理员手动勾选，在交付说明里写明。

完成：每个写操作都对应一个权限点，`tests/rbac/permissions.test.ts` 通过。

## 4. 读取：数据范围与敏感字段

1. 按人划分的模块登记到 `src/lib/auth/data-scope.ts` 的 `SCOPE_MODULES`，并写一个按模块命名的 where 函数（样板 `customerScopeWhere`）；单条访问在 `src/lib/auth/scope-guard.ts` 加一对函数（样板 `canAccessCustomer`、`assertCustomerAccess`）。
2. 列表、详情、汇总、搜索都带上这个 where。用户手输 URL 也能打开详情页，所以详情查不到与无权访问都走 `notFound()`。
3. 敏感字段在服务端按权限返回 `null` 或省略，页面据此去掉整列。查询集中在一个读取模块，页面不直接查表；样板是 `src/lib/erp/purchase-read.ts` 与 `src/lib/erp/purchase-cost.ts`。
4. 同一个字段还会从别处出去，逐个检查：审批表单 `formData`、IM 单据卡片、AI 读动作、上级或关联对象的详情页、传给客户端组件的整行对象。

完成：有测试证明，范围外的成员读不到，没有敏感权限的成员在上面每个出口都拿不到值。

## 5. 页面与写入

1. 列表页：桌面 `Table`，手机 `MobileList`（`src/components/mobile/mobile-list.tsx`），筛选放在 URL 参数里。要列设置或 CSV 导出时，按 `docs/DEVELOPMENT.md` 的「业务列表」一节把列定义放进 `src/lib/lists/`，并新增 `<module>:export` 权限点。
2. 详情页：`PageHeader`、`Properties`、分节，末尾放操作日志 `AuditTimeline`（`src/components/erp/audit-timeline.tsx`）。
3. 写入：模块的 `actions.ts` 里用 `runAction("<module>:write", …)`，zod 校验，先断言数据范围再改。逻辑放进 `src/lib/<module>/`，测试和 AI 动作才能复用。
4. 需要打印时用 `PrintSheet` 与 `PrintButton`（`src/components/print`），约定见 `docs/DEVELOPMENT.md` 的「打印单据」一节，样板是 `src/app/(app)/erp/purchase/[id]/purchase-print.tsx`。

完成：桌面与手机宽度都用 `verify-oa` 技能（`.agents/skills/verify-oa/SKILL.md`）打开过，无横向溢出。

## 6. 审计、搜索与单据卡片

1. 每个写操作在同一事务里调用 `audit(tx, { entityType, entityId, action })`（`src/lib/services/notify.ts`），对象类型与新动作的中文名写进 `src/lib/audit-labels.ts`。`detail` 在审计页和详情页都会显示，不写敏感值。
2. 全局搜索：`src/app/api/search/route.ts`，带权限点与数据范围。
3. 能在聊天里分享的单据：`src/lib/im/types.ts` 加 `RefType`，按类型报错补 `src/lib/im/biz-meta.ts` 与 `src/lib/im/refs.ts`。

完成：`tests/lint/module-registration.test.ts` 通过（它会扫描代码里写过的全部对象类型）。

## 7. AI 与工作流

没有 AI 需求时，在 `tests/lint/module-registration.test.ts` 的豁免表写明，跳到第 8 步。

1. 先读 `docs/agents/ai-and-messages.md`。
2. 动作定义在 `src/lib/ai/actions/catalog.ts`（`AI_ACTION_DEFS`，新业务域加到 `AI_ACTION_DOMAINS`），实现在 `src/lib/ai/actions/domains` 下；新业务域还要归入 `src/lib/ai/studio/center-shared.ts` 的 `STUDIO_MODULES`。
3. 动作复用第 4、5 步的读取与写入函数，权限与页面一致；写动作按影响范围定风险等级。一次对话最多 `MAX_TOOL_ROUNDS` 轮工具调用（`src/lib/ai/tools/limits.ts`），所以一个动作要能返回完成任务所需的全部信息，不要拆成多个小查询。

完成：新动作有测试，覆盖无权限时被拒绝。

## 8. 收尾

`pnpm lint`、`pnpm typecheck`、`tests/lint`、`tests/rbac` 与本模块的测试全部通过。交付说明里列出：新增的权限点与默认岗位、迁移文件名、豁免及原因。

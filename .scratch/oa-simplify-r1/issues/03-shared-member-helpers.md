# 03: PMS 借用的 CRM 通用代码挪到公共位置

**What to build:** PMS 不再依赖 CRM 目录：成员选项类型和活跃成员查询、行内编辑组件、视图切换、输入校验工具挪到公共位置，PMS 和 CRM 都从公共位置导入，CRM 目录里不留副本或转出口，页面、链接和校验提示与原来完全一样。规格见 `../spec.md` 的 Implementation Decisions 第 3 条。

**Blocked by:** 01（死代码清理会删掉 `my-task-list.tsx`，以及 CRM 查询文件里无人引用的导出）

**Status:** ready-for-agent

验收测试：`tests/simplify-r1/spec-03-shared-member-helpers.test.ts`（标 `todo: "#03 …"` 的用例）。

- [ ] `UserOption` 和 `getActiveUsers` 挪到 `src/lib/members.ts`（以 `import "server-only"` 开头；客户端组件只用 `import type`）。
- [ ] `InlineText`、`InlineSelect`、`InlineDate`、`InlineOption` 用 `git mv` 挪到 `src/components/ui/inline-edit.tsx`。
- [ ] `ViewSwitch`、`hrefWith` 用 `git mv` 挪到 `src/components/ui/view-switch.tsx`。
- [ ] `parseInput`、`pickProvided` 用 `git mv` 挪到 `src/lib/validate.ts`。
- [ ] PMS（`src/app/(app)/pms`、`src/components/pms`、`src/lib/pms`）不从 CRM 目录导入任何东西；CRM 改从公共位置导入；CRM 目录里没有这些定义，也不转出口。
- [ ] 视图切换和输入校验工具不在盘点的 M2 清单里，是按实测证据一并挪走的，汇报里要说明。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。

# 02: 审计页借用的分页组件与查询参数工具挪到公共位置

**What to build:** 审计页不再依赖 WMS 目录：分页组件和查询参数工具挪到公共位置，审计页、WMS 和 TMS 页面都从公共位置导入，页面和链接与原来完全一样。规格见 `../spec.md` 的 Implementation Decisions 第 2 条。

**Blocked by:** 01（死代码清理会删掉查询参数工具里无人引用的导出，先删再挪，免得同一个文件改两遍）

**Status:** ready-for-agent

验收测试：`tests/simplify-r1/spec-02-shared-pagination.test.ts`（标 `todo: "#02 …"` 的用例）。

- [ ] 查询参数工具用 `git mv` 挪到 `src/lib/search-params.ts`，分页组件挪到 `src/components/ui/pagination.tsx`，导出名不变；`git diff -M` 显示为重命名，内容只改导入路径。
- [ ] 审计页、WMS、TMS 页面全部改从新位置导入；没有任何文件还从旧位置导入；WMS 目录里不留旧文件或转出口。
- [ ] ERP 自己的查询参数工具（`src/lib/erp/params.ts`）不动。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。

// OA 简化第一轮 #02「审计页借用的分页组件与查询参数工具挪到公共位置」（.scratch/oa-simplify-r1/issues/02-shared-pagination.md）：
// 分页组件和查询参数工具从 WMS 目录挪到公共位置，审计页、WMS 和 TMS 页面都从公共位置导入，WMS 目录里不留旧文件，行为不变。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { exists, importsMatching, loadModule } from "./support";

type SearchParamsRecord = Record<string, string | string[] | undefined>;
type SearchParamsApi = {
  str(v: string | string[] | undefined): string;
  pageNum(v: string | string[] | undefined): number;
};
type PaginationApi = {
  Pagination: ComponentType<{ basePath: string; searchParams: SearchParamsRecord; page: number; pageSize: number; total: number }>;
};

const TODO = { todo: "#02 分页组件与查询参数工具挪到公共位置" };
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, bfcacheId: "" };

describe("#02 审计页借用的分页组件与查询参数工具挪到公共位置", () => {
  it("审计页不从 WMS 目录导入任何东西", TODO, () => {
    assert.deepEqual(importsMatching(["src/app/(app)/settings/audit"], /^@\/(lib|components)\/wms(\/|$)/), []);
  });

  it("WMS 目录里的旧文件已删除，没有任何文件还从旧位置导入", TODO, () => {
    assert.equal(exists("src/lib/wms/params.ts"), false);
    assert.equal(exists("src/components/wms/pagination.tsx"), false);
    assert.deepEqual(importsMatching(["src", "server", "tests"], /^@\/(lib\/wms\/params|components\/wms\/pagination)$/), []);
  });

  it("查询参数工具在 @/lib/search-params，行为不变", TODO, async () => {
    const { str, pageNum } = await loadModule<SearchParamsApi>("@/lib/search-params", ["str", "pageNum"]);
    assert.equal(str("a"), "a");
    assert.equal(str(["b", "c"]), "b");
    assert.equal(str([]), "");
    assert.equal(str(undefined), "");
    assert.equal(pageNum("3"), 3);
    assert.equal(pageNum(["2", "9"]), 2);
    for (const bad of ["0", "-4", "abc", "", undefined]) assert.equal(pageNum(bad), 1, String(bad));
  });

  it("分页组件在 @/components/ui/pagination，照旧保留其他查询参数，第一页的链接不带 page", TODO, async () => {
    const { Pagination } = await loadModule<PaginationApi>("@/components/ui/pagination", ["Pagination"]);
    const html = renderToStaticMarkup(
      createElement(
        AppRouterContext.Provider,
        { value: router as never },
        createElement(Pagination, { basePath: "/settings/audit", searchParams: { q: "login", page: "2" }, page: 2, pageSize: 20, total: 100 }),
      ),
    );
    assert.ok(html.includes('href="/settings/audit?q=login"'), "第 1 页");
    assert.ok(html.includes('href="/settings/audit?q=login&amp;page=3"'), "第 3 页");
    assert.equal(
      renderToStaticMarkup(createElement(Pagination, { basePath: "/settings/audit", searchParams: {}, page: 1, pageSize: 20, total: 0 })),
      "",
    );
  });
});

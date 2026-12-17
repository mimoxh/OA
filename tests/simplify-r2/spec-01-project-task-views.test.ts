// OA 简化第二轮 #01「项目页任务视图只用多维表格」（.scratch/oa-simplify-r2/issues/01-project-task-views.md）：
// 桌面端项目页的任务页签只用锁定本项目的任务多维表格，并作为默认视图；手机端保留按状态分组的任务列表；任务类型管理放在表格上方；
// 自研的看板、列表、时间线删除，旧的 ?view=board|list|timeline 地址回到默认的任务视图。
// 页面照常渲染：只把登录态换成测试用户，权限判断和查询都走真实代码。
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import type { CurrentUser } from "@/lib/auth/dal";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import { createProject } from "@/lib/pms/service";
import { importsMatching, read, sourceFiles } from "./support";

type ProjectPage = (typeof import("@/app/(app)/pms/projects/[id]/page"))["default"];

const TODO = { todo: "#01 项目页任务视图只用多维表格" };

let viewer: CurrentUser;
let projectPage: ProjectPage;
let projectId = "";

const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, bfcacheId: "" };

function render(el: ReactNode, pathname: string, search: Record<string, string>): string {
  return renderToStaticMarkup(
    createElement(
      AppRouterContext.Provider,
      { value: router as never },
      createElement(
        PathnameContext.Provider,
        { value: pathname },
        createElement(SearchParamsContext.Provider, { value: new URLSearchParams(search) }, el),
      ),
    ),
  );
}

async function renderProject(search: Record<string, string> = {}): Promise<string> {
  const el = await projectPage({ params: Promise.resolve({ id: projectId }), searchParams: Promise.resolve(search) } as Parameters<ProjectPage>[0]);
  return render(el, `/pms/projects/${projectId}`, search);
}

const showsTaskViews = (html: string) => html.includes(`data-project-task-table="${projectId}"`) && html.includes("data-mobile-task-list");

before(async () => {
  const dalFile = require.resolve("@/lib/auth/dal");
  const realDal = await import("@/lib/auth/dal");
  require.cache[dalFile]!.exports = {
    ...realDal,
    getCurrentUser: async () => viewer,
    requireUser: async () => viewer,
    requirePermission: async () => viewer,
  };
  projectPage = (await import("@/app/(app)/pms/projects/[id]/page")).default;

  const role = await db.role.create({ data: { key: "admin", name: "超级管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const user = await db.user.create({ data: { email: "pm@simplify.test", name: "项目负责人", passwordHash: "h", roleId: role.id } });
  viewer = {
    id: user.id,
    name: user.name,
    email: user.email,
    avatarColor: user.avatarColor,
    title: null,
    roleKey: role.key,
    roleName: role.name,
    roles: [],
    departmentId: null,
    departmentName: null,
    permissions: ["admin"],
    dataScopes: ALL_DATA_SCOPES,
    superAdmin: true,
    railPins: [],
    railOrder: [],
  };
  projectId = (await createProject(db, viewer, { name: "简化验收项目", ownerId: viewer.id })).id;
});

describe("#01 项目页任务视图只用多维表格", () => {
  it("默认打开项目页：桌面是锁定本项目的任务多维表格，手机是按状态分组的任务列表", TODO, async () => {
    assert.ok(showsTaskViews(await renderProject()));
  });

  it("旧的 ?view=board / list / timeline 和 ?view=base 地址都显示同一个任务视图", TODO, async () => {
    for (const view of ["board", "list", "timeline", "base"]) assert.ok(showsTaskViews(await renderProject({ view })), view);
  });

  it("页签只剩任务、里程碑、成员、统计，没有看板、列表、时间线、多维表格的单独页签", TODO, async () => {
    const html = await renderProject();
    for (const view of ["board", "list", "timeline", "base"]) assert.ok(!html.includes(`view=${view}`), view);
    for (const view of ["milestones", "members", "overview"]) assert.ok(html.includes(`view=${view}`), view);
  });

  it("项目负责人在默认的任务视图里能打开任务类型管理", async () => {
    assert.ok((await renderProject()).includes("任务类型"));
  });

  it("自研的看板、列表、时间线组件已删除，也没有文件再导入时间线", TODO, () => {
    assert.deepEqual(
      sourceFiles("src").filter((f) => /export\s+function\s+(TaskBoard|TaskList|Timeline)\b/.test(read(f))),
      [],
    );
    assert.deepEqual(importsMatching(["src"], /^@\/components\/pms\/timeline$/), []);
  });
});

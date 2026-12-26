// Seam 4（PRJ001-26）项目页隐藏「独立任务」（#31）、顶栏收进「更多」（#32）、静态二次清扫（#33）。
// 顶栏以真实账号渲染项目页来数；菜单里的操作是否都能用、首行数据上方一共多少控件，在 cdp/project-topbar.mjs 里用真实浏览器验。
// 「项目页任务视图只用多维表格」的既有验收在 tests/simplify-r2/spec-01-project-task-views.test.ts，本组改动后必须保持通过。
import "./setup-db";
import { renderPage, setSessionUser } from "./render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { GET as tableRoute } from "@/app/api/base/[app]/[table]/route";
import ProjectPage from "@/app/(app)/pms/projects/[id]/page";
import { createBaseTableClient } from "@/components/base/lib/table-client";
import { db } from "@/lib/db";
import { duplicateFunctions, unreferencedExports } from "./static-scan.mjs";
import { all, byAttr, pending, ROOT, shownOn, textOf, type El } from "./support";

let managerId = "";
let viewerId = "";
let projectId = "";

before(async () => {
  const role = async (key: string, permissions: string[]) =>
    (await db.role.create({ data: { key, name: key, permissions: JSON.stringify(permissions), permVersion: 2, dataScopes: JSON.stringify({ pms: "ALL" }) } })).id;
  const user = async (key: string, roleId: string) => (await db.user.create({ data: { email: `${key}@oa5.test`, name: key, passwordHash: "x", roleId } })).id;
  managerId = await user("负责人", await role("pm-5t", ["pms:view", "pms:write", "pms:manage"]));
  viewerId = await user("只读成员", await role("viewer-5t", ["pms:view"]));
  projectId = (
    await db.project.create({
      data: { code: "ALP", name: "Alpha", ownerId: managerId, status: "ACTIVE", members: { create: [{ userId: managerId, role: "owner" }, { userId: viewerId, role: "viewer" }] } },
    })
  ).id;
});

after(() => db.$disconnect());

/** 顶栏里项目页自己的控件：不算面包屑，也不算全站都有的搜索和 AI Studio */
async function topbar(userId: string, device: "desktop" | "mobile"): Promise<El[]> {
  const page = await renderPage(userId, ProjectPage, { pathname: `/pms/projects/${projectId}`, params: { id: projectId } });
  const nav = all(page, (e) => e.tag === "nav")[0];
  const shared = (e: El) => "data-topbar-search" in e.attrs || "data-ai-studio-toggle" in e.attrs;
  const controls = all(nav.parent!, (e) => (e.tag === "button" || e.tag === "a") && !shared(e) && shownOn(e, device));
  const crumbs = new Set(all(nav));
  return controls.filter((e) => !crumbs.has(e));
}
const nameOf = (e: El) => e.attrs["aria-label"] || textOf(e).trim();

describe("#31 项目页不再出现必然为空的「独立任务」视图", () => {
  const views = async (scope: Record<string, string>) => {
    const viaRoute = async (input: RequestInfo | URL) => tableRoute(new Request(new URL(String(input), "http://oa.test")), { params: Promise.resolve({ app: "pms", table: "task" }) });
    setSessionUser(managerId);
    try {
      return (await createBaseTableClient("pms", "task", scope, { fetch: viaRoute as typeof fetch }).load()).views.map((v) => v.id);
    } finally {
      setSessionUser(null);
    }
  };

  it("限定到一个项目时没有「独立任务」，其余六个视图和顺序不变", pending("#31 隐藏独立任务"), async () => {
    assert.deepEqual(await views({ projectId }), ["preset_mine", "preset_created", "preset_collab", "preset_all", "preset_board", "preset_gantt"]);
  });

  it("任务中心不限定项目，七个视图都在", async () => {
    assert.deepEqual(await views({}), ["preset_mine", "preset_created", "preset_collab", "preset_standalone", "preset_all", "preset_board", "preset_gantt"]);
  });
});

describe("#32 桌面顶栏只留主操作，其余收进「更多」", () => {
  it("权限最全的人看到的顶栏：新建任务加一个「更多」下拉，最多三个控件（原来六个）", pending("#32 顶栏收纳"), async () => {
    const controls = await topbar(managerId, "desktop");
    const names = controls.map(nameOf);
    assert.ok(controls.length <= 3, names.join("、"));
    assert.equal(names.filter((n) => n.includes("新建")).length, 1, names.join("、"));
    const more = controls.find((e) => nameOf(e).includes("更多"));
    assert.equal(more?.attrs["aria-haspopup"], "menu", names.join("、"));
  });

  it("只读成员的顶栏没有新建、编辑和删除", async () => {
    const names = (await topbar(viewerId, "desktop")).map(nameOf).join("、");
    assert.doesNotMatch(names, /新建|编辑|删除/);
  });

  it("手机顶栏不变：新建任务和「更多操作」两个", async () => {
    assert.deepEqual((await topbar(managerId, "mobile")).map(nameOf), ["新建任务", "更多操作"]);
    assert.equal(byAttr(await renderPage(managerId, ProjectPage, { pathname: "/", params: { id: projectId } }), "data-mobile-task-list").length, 1);
  });
});

/** 基线 bbb4c95 上除了定义没有任何地方提到的导出（按词查过全部代码、脚本和文档） */
const UNREFERENCED =
  "sendTaskCardAction updateBotRoleTagAction getMeId useRemark canAccessTask isComputedField isCalendarProperty splitFields RAIL_WEB_PIN_MAX DOCUMENT_KINDS " +
  "isPersonalSpaceOf MemberWithUser BridgeSyncPayload assertOrcaAdmin assertOrcaMemberView ownedNodeWhere ownedHostWhere ORCA_BOT_GRANT_LEVELS assertOwnsHost " +
  "listOrphanBridgeNodes assertCanManageOrcaTargetProject computeOrcaCountsForMember timeAgo fmtDateTime BOT_STATUS_META botSearchText runSearchText workerSearchText " +
  "PEER_STATE_META SESSION_TYPE_COLOR TaskStatus assertViewTask";
/** 同一基线上逐字重复、可以安全合并的纯函数：没有跨客户端与服务端边界。其余重复（SSRF 校验、桌面端启动、组件里的小闭包）不在本轮范围 */
const DUPLICATED = "movementRefHref sourceMessageHref isSameOrigin snippet snippetOf eventTimeText formatEventTime isUniqueViolation isP2002 markdownJson parseDim";

describe("#33 静态二次清扫", () => {
  it("没有任何地方引用的导出已删除（或已经有人用了）", pending("#33 静态清扫"), () => {
    const names = new Set(UNREFERENCED.split(" "));
    assert.deepEqual(unreferencedExports(ROOT).filter((e) => names.has(e.name)).map((e) => `${e.file} ${e.name}`), []);
  });

  it("逐字重复的纯函数只剩一份（换了名字或搬了位置也算同一份）", pending("#33 静态清扫"), () => {
    const names = new Set(DUPLICATED.split(" "));
    const left = duplicateFunctions(ROOT).filter((group) => group.some((f) => names.has(f.name)));
    assert.deepEqual(left.map((group) => group.map((f) => `${f.file} ${f.name}`).join(" = ")), []);
  });
});

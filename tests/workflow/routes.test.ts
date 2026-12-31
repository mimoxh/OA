// OA 工作流 v2 #102：更名「工作流」，页面迁到 /workflows。旧地址带着查询参数跳到新地址（通知、消息卡片与书签里还有旧链接），
// 链接只从 workflowHref 产生。
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { NextRequest } from "next/server";
import { parentRoute, parentRoutes, resolveBack } from "@/components/mobile/route-parent";
import { db } from "@/lib/db";
import { ensureWorkspaceDefaults, refreshRenamedDefaults } from "@/lib/setup/defaults";
import { workflowHref, workflowRunsHref } from "@/lib/workflow/href";
import { proxy } from "@/proxy";

const ROOT = path.resolve(__dirname, "../..");
const PAGES = path.join(ROOT, "src/app/(app)");

/** 打开旧地址，返回跳去哪里 */
async function openOld(url: string): Promise<string> {
  const { default: LegacyPage } = await import("@/app/(app)/studio/workflows/[[...rest]]/page");
  const { pathname, searchParams } = new URL(url, "http://oa.test");
  const rest = pathname.split("/").slice(3);
  const query: Record<string, string | string[]> = {};
  for (const key of new Set(searchParams.keys())) {
    const all = searchParams.getAll(key);
    query[key] = all.length > 1 ? all : all[0];
  }
  try {
    await LegacyPage({ params: Promise.resolve(rest.length ? { rest } : {}), searchParams: Promise.resolve(query) });
  } catch (e) {
    const [kind, , to, status] = String((e as { digest?: string }).digest).split(";");
    // 用临时跳转：永久跳转会被浏览器一直记住，回退到旧版后旧地址就打不开了
    assert.deepEqual([kind, status], ["NEXT_REDIRECT", "307"]);
    return to;
  }
  throw new Error("没有跳转");
}

const MOVED = [
  ["/studio/workflows?q=%E5%91%A8%E6%8A%A5&status=enabled&page=2", "/workflows?q=%E5%91%A8%E6%8A%A5&status=enabled&page=2"],
  ["/studio/workflows/w1?panel=runs&tag=a&tag=b", "/workflows/w1?panel=runs&tag=a&tag=b"],
  ["/studio/workflows/w1/runs/r1?node=n1", "/workflows/w1/runs/r1?node=n1"],
] as const;

describe("旧地址", () => {
  it("列表、画布、运行详情都跳到新地址，保留查询参数", async () => {
    for (const [from, to] of MOVED) assert.equal(await openOld(from), to);
    assert.equal(await openOld("/studio/workflows"), "/workflows");
  });

  it("地址里的特殊字符不会改变去处", async () => {
    assert.equal(await openOld("/studio/workflows/a%2F..%2F..%3Fx=1"), "/workflows/a%2F..%2F..%3Fx%3D1");
    assert.equal(await openOld("/studio/workflows/%E0%A4%A"), "/workflows/%25E0%25A4%25A");
  });

  it("未登录打开旧地址：登录页记住完整地址，登录后仍到新地址", async () => {
    for (const [from, to] of MOVED) {
      const res = await proxy(new NextRequest(`http://oa.test${from}`));
      const login = new URL(res.headers.get("location")!);
      assert.equal(login.pathname, "/login");
      assert.equal(await openOld(login.searchParams.get("next")!), to);
    }
  });
});

describe("新地址", () => {
  it("workflowHref 给出列表、流程与运行的地址，对应的页面都存在", () => {
    assert.deepEqual([workflowHref(), workflowHref("w1"), workflowHref("w1", "r1")], ["/workflows", "/workflows/w1", "/workflows/w1/runs/r1"]);
    for (const page of ["", "[id]", "[id]/runs", "[id]/runs/[runId]"]) assert.ok(fs.existsSync(path.join(PAGES, "workflows", page, "page.tsx")), page);
  });

  it("手机返回：运行 → 流程 → 流程列表 → 工作", () => {
    assert.equal(parentRoute(workflowHref("w1", "r1")), workflowHref("w1"));
    assert.equal(parentRoute(workflowHref("w1")), workflowHref());
    assert.equal(parentRoute(workflowHref()), "/work");
    // 从运行列表以外的地方（如流程列表）直接进运行详情，也能退回去
    assert.ok(parentRoutes(workflowHref("w1", "r1"))!.includes(workflowHref()));
    // 从运行记录列表进运行详情，退回列表；列表再退回流程
    assert.deepEqual(resolveBack(workflowHref("w1", "r1"), [workflowRunsHref("w1"), workflowHref("w1", "r1")]), { kind: "history" });
    assert.equal(parentRoute(workflowRunsHref("w1")), workflowHref("w1"));
    // 从协作中心的入口进来，退回协作中心
    assert.deepEqual(resolveBack(workflowHref(), ["/studio", workflowHref()]), { kind: "history" });
  });
});

describe("审批流程的默认说明", () => {
  it("没改过的更新为新名称，管理员改过的不动", async () => {
    await ensureWorkspaceDefaults(db);
    const where = { key: "workflow_publish" };
    const read = async () => (await db.approvalFlow.findUniqueOrThrow({ where })).description;
    const current = await read();
    assert.doesNotMatch(current ?? "", /AI 工作流/);
    await db.approvalFlow.update({ where, data: { description: `AI ${current}` } });
    await refreshRenamedDefaults(db);
    assert.equal(await read(), current);
    await db.approvalFlow.update({ where, data: { description: "AI 工作流发布前由部门确认" } });
    await refreshRenamedDefaults(db);
    assert.equal(await read(), "AI 工作流发布前由部门确认");
  });
});

describe("源码扫描", () => {
  /** 用来认出旧数据的旧文字 */
  const OLD_NAME_COMPAT = ["src/lib/setup/defaults.ts: const OLD_PUBLISH_DESCRIPTION"];
  const REDIRECT = "src/app/(app)/studio/workflows/[[...rest]]/page.tsx";

  const files = ["src", "server", "docs"].flatMap((dir) =>
    (fs.readdirSync(path.join(ROOT, dir), { recursive: true }) as string[])
      .map((f) => `${dir}/${f.replaceAll("\\", "/")}`)
      .filter((f) => /\.(tsx?|css|md)$/.test(f) && !f.startsWith("src/generated/")),
  );
  const hits = (re: RegExp, skip: readonly string[]) =>
    files.flatMap((f) => (skip.includes(f) ? [] : fs.readFileSync(path.join(ROOT, f), "utf8").split("\n").flatMap((line) => (re.test(line) ? [`${f}: ${line.trim()}`] : []))));

  it("旧路由只出现在跳转页与认旧通知的常量", () => {
    assert.ok(files.includes(REDIRECT));
    assert.deepEqual(hits(/studio\\?\/workflows/, [REDIRECT]), ['src/lib/workflow/href.ts: export const LEGACY_WORKFLOW_BASE = "/studio/workflows";']);
  });

  it("新路由的地址只在 workflowHref 里写", () => {
    const literal = /(?<!PageProps<)["'`(]\/workflows(?![\w-])/;
    assert.deepEqual(hits(literal, ["src/lib/workflow/href.ts"]).filter((h) => !h.startsWith("docs/")), []);
  });

  it("界面、通知与说明都叫「工作流」", () => {
    const found = hits(/AI 工作流/, []).filter((h) => !OLD_NAME_COMPAT.some((c) => h.startsWith(c)));
    assert.deepEqual(found, []);
  });
});

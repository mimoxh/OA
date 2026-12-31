// OA 工作流 v2 #101：工作流是常驻能力，没有停用开关。库里留着旧版写入的「workflow 停用」记录时，
// 页面、Server Action、接口照常可用；应用管理里没有它，伪造请求也停不掉。
// 会话用真实令牌，只替换 next/headers 的 cookies；权限、应用开关与查询都走真实代码。
import "./setup-db";
import "next/headers";
import "next/cache";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { NextRequest } from "next/server";
import { SESSION_COOKIE, signSessionToken } from "@/lib/auth/token";
import { getDisabledApps, getEnabledAppKeys } from "@/lib/apps-store";
import { db } from "@/lib/db";
import { MODULES, PLUGIN_MODULES, hasPermission, isAlwaysOnModule, isPluginModule } from "@/lib/permissions";
import { ROLE_TEMPLATES } from "@/lib/setup/defaults";

let token = "";
const patch = (id: string, exports: Record<string, unknown>) => Object.assign(require.cache[require.resolve(id)]!.exports as object, exports);
patch("next/headers", { cookies: async () => ({ get: (name: string) => (name === SESSION_COOKIE ? { value: token } : undefined) }) });
patch("next/cache", { revalidatePath: () => {} });

const login = async (userId: string) => void (token = await signSessionToken({ userId }));
const legacyRow = () => db.appSetting.findUnique({ where: { key: "workflow" } });

const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, bfcacheId: "" };
function render(el: ReactNode, pathname: string): string {
  const search = createElement(SearchParamsContext.Provider, { value: new URLSearchParams() }, el);
  return renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router as never }, createElement(PathnameContext.Provider, { value: pathname }, search)));
}

before(async () => {
  for (const [id, perms] of [["root", ["admin"]], ["editor", ["workflow:view", "workflow:edit"]], ["plain", ["docs:view"]]] as const) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: `角色-${id}`, permissions: JSON.stringify(perms), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
  await db.workflow.create({ data: { id: "wf", name: "周报汇总", ownerId: "editor" } });
});

beforeEach(async () => {
  await db.appSetting.deleteMany();
  await db.appSetting.create({ data: { key: "workflow", enabled: false } });
});

describe("常驻能力", () => {
  it("不是可选插件；没有记录、记录为停用或启用，都算启用", async () => {
    assert.equal(isPluginModule("workflow"), false);
    assert.ok(!PLUGIN_MODULES.some((m) => (m.key as string) === "workflow"));
    assert.deepEqual(MODULES.filter((m) => isAlwaysOnModule(m.key)).map((m) => m.key), ["workflow"]);
    for (const enabled of [null, false, true]) {
      await db.appSetting.deleteMany();
      if (enabled !== null) await db.appSetting.create({ data: { key: "workflow", enabled } });
      assert.equal((await getDisabledApps(db)).has("workflow"), false, String(enabled));
      assert.equal((await getEnabledAppKeys(db)).has("workflow"), true, String(enabled));
    }
  });

  it("内置角色里只有超级管理员有 workflow 权限", () => {
    for (const r of ROLE_TEMPLATES) {
      assert.equal(r.permissions.some((p) => p.startsWith("workflow:")), false, r.key);
      assert.equal(hasPermission(r.permissions, "workflow:view"), r.key === "admin", r.key);
    }
  });
});

describe("库里有旧的停用记录", () => {
  it("页面照常打开，不跳停用页；没有权限的仍跳无权限页", async () => {
    const { default: WorkflowsPage } = await import("@/app/(app)/studio/workflows/page");
    const open = () => WorkflowsPage({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as Parameters<typeof WorkflowsPage>[0]);
    await login("editor");
    assert.match(render(await open(), "/studio/workflows"), /周报汇总/);
    await login("plain");
    await assert.rejects(open, (e: { digest?: string }) => !!e.digest?.includes("/forbidden?p=workflow%3Aview"));
  });

  it("Server Action 照常执行", async () => {
    const { createWorkflowAction } = await import("@/app/(app)/studio/workflows/actions");
    await login("editor");
    const res = await createWorkflowAction({ name: "新流程", description: "" });
    assert.ok(res.ok, JSON.stringify(res));
  });

  it("接口按权限与参数返回，不返回 403 停用", async () => {
    const { POST } = await import("@/app/api/workflow/[id]/generate/route");
    await login("root");
    const req = new NextRequest("http://oa.test/api/workflow/nope/generate", { method: "POST", headers: { origin: "http://oa.test", host: "oa.test" }, body: JSON.stringify({ agentId: "a", prompt: "写周报" }) });
    assert.equal((await POST(req, { params: Promise.resolve({ id: "nope" }) })).status, 404);
  });
});

describe("应用管理", () => {
  it("不出现工作流卡片，其他应用与插件照旧", async () => {
    const { default: AppsPage } = await import("@/app/(app)/settings/apps/page");
    await login("root");
    const html = render(await AppsPage(), "/settings/apps");
    const cards = [...html.matchAll(/data-app-card="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(cards, ["docs", "oa", "crm", "erp", "finance", "wms", "tms", "pms", "orca"]);
    assert.doesNotMatch(html, /工作流/);
  });

  it("伪造的启停请求都被拒绝，旧记录与审计不变；其他应用仍可启停", async () => {
    const { setAppEnabled } = await import("@/app/(app)/settings/actions");
    await login("root");
    const saved = await legacyRow();
    for (const enabled of [false, true]) {
      const res = await setAppEnabled("workflow", enabled);
      assert.ok(!res.ok && /常驻/.test(res.error), JSON.stringify(res));
    }
    assert.deepEqual(await legacyRow(), saved);
    assert.equal(await db.auditLog.count({ where: { entityType: "app" } }), 0);
    assert.ok((await setAppEnabled("orca", true)).ok);
  });
});

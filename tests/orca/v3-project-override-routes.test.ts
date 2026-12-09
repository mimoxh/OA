import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { buildV3Payloads } from "./v3-fixture";

let currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = { id: dalPath, filename: dalPath, loaded: true, exports: {
  getCurrentUser: async () => currentUser,
  getEnabledApps: async () => getEnabledAppKeys(db),
  isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
  can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
} } as unknown as NodeJS.Module;

let postMerge: typeof import("@/app/api/orca/projects/logical/merge/route").POST;
let postSplit: typeof import("@/app/api/orca/projects/logical/split/route").POST;
let postRename: typeof import("@/app/api/orca/projects/logical/rename/route").POST;
let postSuggestion: typeof import("@/app/api/orca/projects/suggestions/[id]/route").POST;
let getProjects: typeof import("@/app/api/orca/projects/route").GET;

function makeUser(id: string, permissions: string[], superAdmin: boolean): CurrentUser {
  return { id, name: id, email: `${id}@x.test`, avatarColor: "#334155", title: null, roleKey: superAdmin ? "admin" : "member", roleName: "r", roles: [], departmentId: null, departmentName: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: "ALL" as never }, superAdmin, railPins: [], railOrder: [] } as CurrentUser;
}

function post(url: string, body: unknown) {
  return new NextRequest(`http://x${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

async function reingest(nodeIds: { windows: string; mac: string }) {
  const payloads = buildV3Payloads();
  const winNode = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: nodeIds.windows } });
  const macNode = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: nodeIds.mac } });
  await ingestBridgeSyncV3(db, winNode, payloads.windows, new Date());
  await ingestBridgeSyncV3(db, macNode, payloads.mac, new Date());
}

let ctx: { admin: CurrentUser; member: CurrentUser; memberId: string; adminId: string; nodeIds: { windows: string; mac: string } } | null = null;
async function boot() {
  if (ctx) return ctx;
  ({ POST: postMerge } = await import("@/app/api/orca/projects/logical/merge/route"));
  ({ POST: postSplit } = await import("@/app/api/orca/projects/logical/split/route"));
  ({ POST: postRename } = await import("@/app/api/orca/projects/logical/rename/route"));
  ({ POST: postSuggestion } = await import("@/app/api/orca/projects/suggestions/[id]/route"));
  ({ GET: getProjects } = await import("@/app/api/orca/projects/route"));
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v3ovr-${suffix}`, name: "v3ovr", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const adminDb = await db.user.create({ data: { email: `v3ovr-admin-${suffix}@oa.test`, name: "admin", passwordHash: "h", roleId: role.id } });
  const memberDb = await db.user.create({ data: { email: `v3ovr-member-${suffix}@oa.test`, name: "member", passwordHash: "h", roleId: role.id } });
  const windows = await db.orcaBridgeNode.create({ data: { name: "WinOvr", tokenHash: `hash-win-ovr-${suffix}`, tokenPrefix: `oa_orca_winovr_${suffix}`, platform: "win32", lastSyncedAt: new Date() } });
  const mac = await db.orcaBridgeNode.create({ data: { name: "MacOvr", tokenHash: `hash-mac-ovr-${suffix}`, tokenPrefix: `oa_orca_macovr_${suffix}`, platform: "darwin", lastSyncedAt: new Date() } });
  const payloads = buildV3Payloads();
  await ingestBridgeSyncV3(db, windows, payloads.windows, new Date());
  await ingestBridgeSyncV3(db, mac, payloads.mac, new Date());
  ctx = {
    admin: makeUser(adminDb.id, ["admin"], true),
    member: makeUser(memberDb.id, ["orca:view", "pms:view"], false),
    memberId: memberDb.id, adminId: adminDb.id,
    nodeIds: { windows: windows.id, mac: mac.id },
  };
  return ctx;
}

before(async () => { await boot(); });

/** 找到跨机逻辑项目（两台主机各一个 setup 最适合 merge/split 验证）。 */
async function crossMachineProject() {
  const rows = await db.orcaProject.findMany({ where: { hostSetups: { some: { removedAt: null } } }, include: { hostSetups: { where: { removedAt: null } } } });
  const cross = rows.filter((p) => new Set(p.hostSetups.map((s) => s.instanceId)).size > 1 && p.hostSetups.length >= 2);
  return cross[0] ?? null;
}

describe("v3 project override routes", () => {
  it("merge/split/rename/suggestion: 401 / member-403 / admin-200 / audit / no rollback / 400", async () => {
    const { admin, member, memberId, adminId, nodeIds } = await boot();
    const proj = await crossMachineProject();
    assert.ok(proj, "fixture 应至少有一个跨机逻辑项目");
    const [sa, sb] = proj.hostSetups;
    assert.ok(sa && sb);

    // 401 unauthenticated
    currentUser = null;
    for (const r of [
      await postMerge(post("/api/orca/projects/logical/merge", { setupRefA: sa.orcaRepoId, setupRefB: sb.orcaRepoId })),
      await postSplit(post("/api/orca/projects/logical/split", { setupRef: sa.orcaRepoId })),
      await postRename(post("/api/orca/projects/logical/rename", { projectId: proj.id, name: "X" })),
    ]) assert.equal(r.status, 401);

    // member 403 且不产生 override 行
    currentUser = member;
    const beforeOverrides = await db.orcaProjectMergeOverride.count();
    for (const r of [
      await postMerge(post("/api/orca/projects/logical/merge", { setupRefA: sa.orcaRepoId, setupRefB: sb.orcaRepoId })),
      await postSplit(post("/api/orca/projects/logical/split", { setupRef: sa.orcaRepoId })),
      await postRename(post("/api/orca/projects/logical/rename", { projectId: proj.id, name: "X" })),
    ]) assert.equal(r.status, 403);
    assert.equal(await db.orcaProjectMergeOverride.count(), beforeOverrides);

    // 400 invalid：merge 同一个 ref / 缺 ref
    currentUser = admin;
    const badMerge = await postMerge(post("/api/orca/projects/logical/merge", { setupRefA: sa.orcaRepoId, setupRefB: sa.orcaRepoId }));
    assert.equal(badMerge.status, 400);
    const badSplit = await postSplit(post("/api/orca/projects/logical/split", {}));
    assert.equal(badSplit.status, 400);

    // admin split：setup 独立成自己的项目
    const beforeProjects = await db.orcaProject.count();
    const splitRes = await postSplit(post("/api/orca/projects/logical/split", { setupRef: sa.orcaRepoId }));
    assert.equal(splitRes.status, 200);
    const saAfter = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sa.id } });
    const sbAfter = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sb.id } });
    assert.notEqual(saAfter.projectId, sbAfter.projectId, "split 后两 setup 不应同属一个项目");
    assert.ok(await db.auditLog.count({ where: { entityType: "orca_project", action: "split", userId: adminId } }) > 0);
    // 二次同步不回滚
    await reingest(nodeIds);
    assert.equal((await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sa.id } })).projectId, saAfter.projectId);
    assert.equal((await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sb.id } })).projectId, sbAfter.projectId);

    // admin merge：两 setup 合并回一个项目
    const mergeRes = await postMerge(post("/api/orca/projects/logical/merge", { setupRefA: sa.orcaRepoId, setupRefB: sb.orcaRepoId }));
    assert.equal(mergeRes.status, 200);
    assert.equal((await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sa.id } })).projectId, (await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sb.id } })).projectId);
    assert.ok(await db.auditLog.count({ where: { entityType: "orca_project", action: "merge", userId: adminId } }) > 0);
    await reingest(nodeIds);
    assert.equal((await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sa.id } })).projectId, (await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sb.id } })).projectId);
    const mergedProjectId = (await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sa.id } })).projectId!;
    void beforeProjects;

    // admin rename：displayName 变为自定义名
    const renameRes = await postRename(post("/api/orca/projects/logical/rename", { projectId: mergedProjectId, name: "合并后的项目X" }));
    assert.equal(renameRes.status, 200);
    const list = await (await getProjects()).json();
    const renamed = list.projects.find((p: { id: string }) => p.id === mergedProjectId);
    assert.equal(renamed.displayName, "合并后的项目X");
    assert.ok(await db.auditLog.count({ where: { entityType: "orca_project", action: "rename", userId: adminId } }) > 0);
    await reingest(nodeIds);
    const list2 = await (await getProjects()).json();
    assert.equal(list2.projects.find((p: { id: string }) => p.id === mergedProjectId)?.displayName, "合并后的项目X", "重命名不得在二次同步后回滚");

    // suggestion：构造 PENDING 建议（若无则用规则候选输入直接 upsert —— 见 deviation：fixture 不一定产出）
    let suggestion = await db.orcaProjectMergeSuggestion.findFirst({ where: { status: "PENDING" } });
    if (!suggestion) {
      // 选一个未合并的跨机对，通过 reingest 触发规则；fixture 无法保证时退回手工构造一对 ref
      const other = proj.hostSetups.find((x) => x.id !== sa.id) ?? sb;
      suggestion = await db.orcaProjectMergeSuggestion.create({ data: { pairKey: `test-${Date.now()}`, setupRefA: sa.orcaRepoId, setupRefB: other.orcaRepoId, rule: "B_NO_LINEAGE", reason: "测试构造建议" } });
    }
    // member 403 且状态不变
    currentUser = member;
    const memSug = await postSuggestion(post(`/api/orca/projects/suggestions/${suggestion.id}`, { decision: "IGNORE" }), { params: Promise.resolve({ id: suggestion.id }) });
    assert.equal(memSug.status, 403);
    assert.equal((await db.orcaProjectMergeSuggestion.findUniqueOrThrow({ where: { id: suggestion.id } })).status, "PENDING");
    // invalid decision 400
    currentUser = admin;
    const badSug = await postSuggestion(post(`/api/orca/projects/suggestions/${suggestion.id}`, { decision: "MAYBE" }), { params: Promise.resolve({ id: suggestion.id }) });
    assert.equal(badSug.status, 400);
    // admin IGNORE
    const ignRes = await postSuggestion(post(`/api/orca/projects/suggestions/${suggestion.id}`, { decision: "IGNORE" }), { params: Promise.resolve({ id: suggestion.id }) });
    assert.equal(ignRes.status, 200);
    assert.equal((await db.orcaProjectMergeSuggestion.findUniqueOrThrow({ where: { id: suggestion.id } })).status, "IGNORED");
    assert.ok(await db.auditLog.count({ where: { entityType: "orca_project_suggestion", action: "ignore", userId: adminId } }) > 0);
    // IGNORE 后不再被重新建议
    await reingest(nodeIds);
    assert.equal((await db.orcaProjectMergeSuggestion.findUniqueOrThrow({ where: { id: suggestion.id } })).status, "IGNORED");

    // admin ACCEPT：新建第二个建议并 ACCEPT -> 两 setup 合并
    const sug2 = await db.orcaProjectMergeSuggestion.create({ data: { pairKey: `test2-${Date.now()}`, setupRefA: sa.orcaRepoId, setupRefB: sb.orcaRepoId, rule: "B_NO_LINEAGE", reason: "测试构造建议2" } });
    const accRes = await postSuggestion(post(`/api/orca/projects/suggestions/${sug2.id}`, { decision: "ACCEPT" }), { params: Promise.resolve({ id: sug2.id }) });
    assert.equal(accRes.status, 200);
    assert.equal((await db.orcaProjectMergeSuggestion.findUniqueOrThrow({ where: { id: sug2.id } })).status, "ACCEPTED");
    assert.equal((await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sa.id } })).projectId, (await db.orcaHostSetup.findUniqueOrThrow({ where: { id: sb.id } })).projectId);
    assert.ok(await db.auditLog.count({ where: { entityType: "orca_project_suggestion", action: "accept", userId: adminId } }) > 0);
    assert.ok(memberId);
  });
});

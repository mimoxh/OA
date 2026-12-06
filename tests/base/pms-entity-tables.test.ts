// PMS 项目 / 里程碑 / 工时实体表：字段装配、按项目范围的可见性、写入权限与 501。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ALL_DATA_SCOPES, DEFAULT_DATA_SCOPES, type DataScopeMap } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import type { BaseContext, BaseUser } from "@/lib/base/server/source";
import { createRow, loadTablePayload, queryRows, removeRows, updateRow } from "@/lib/base/server/service";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";

let fx: Fixture;
const realFetch = globalThis.fetch;

const SELF: DataScopeMap = { ...DEFAULT_DATA_SCOPES, pms: "SELF" };

function user(key: string, permissions: string[], dataScopes = SELF): BaseUser {
  return { id: fx.ids[key], name: key, departmentId: null, dataScopes, permissions };
}
const alice = () => ({ client: db, user: user("alice", ["pms:view", "ai:use"]) }) as BaseContext;
const bob = () => ({ client: db, user: user("bob", ["pms:view", "ai:use"]) }) as BaseContext;
const mgr = () => ({ client: db, user: user("mgr", ["pms:view", "pms:write", "pms:manage", "ai:use"], { ...ALL_DATA_SCOPES }) }) as BaseContext;

let projectId: string;
let standaloneTaskId: string;

before(async () => {
  globalThis.fetch = (async () => new Response("{}")) as typeof fetch;
  fx = await setupGateway([
    { key: "alice", perms: ["pms:view", "ai:use"] },
    { key: "bob", perms: ["pms:view", "ai:use"] },
    { key: "mgr", perms: ["pms:view", "pms:write", "pms:manage", "ai:use"], scopes: { pms: "ALL" } },
  ]);
  projectId = (
    await db.project.create({
      data: { name: "visible-proj", code: "VPJ", ownerId: fx.ids.mgr, members: { create: [{ userId: fx.ids.mgr, role: "owner" }, { userId: fx.ids.alice, role: "member" }] } },
    })
  ).id;
  // bob 的私密项目：alice / mgr（SELF 之外的 mgr 是 ALL，可见）— mgr 用 ALL 范围
  await db.project.create({ data: { name: "bob-secret", code: "BSC", ownerId: fx.ids.bob, members: { create: [{ userId: fx.ids.bob, role: "owner" }] } } });
  await db.project.create({ data: { name: "壳", code: "TODO-bob", ownerId: fx.ids.bob } });
  const t = await db.task.create({ data: { title: "独立工时任务", no: 1, projectId: null, reporterId: fx.ids.alice, status: "TODO", priority: "MEDIUM" } });
  standaloneTaskId = t.id;
  await db.taskCollaborator.create({ data: { taskId: t.id, userId: fx.ids.bob } });
});

after(async () => {
  globalThis.fetch = realFetch;
  await fx.close();
});

describe("项目表", () => {
  it("字段装配与可见性：SELF 只看到成员 / 公开项目，看不到 TODO 壳", async () => {
    const payload = await loadTablePayload(alice(), "pms", "project");
    const ids = payload.table.fields.map((f) => f.id);
    for (const f of ["sys_title", "sys_code", "sys_status", "sys_owner", "sys_visibility", "sys_budget"]) assert.ok(ids.includes(f), `缺 ${f}`);
    assert.ok(payload.views.some((v) => v.id === "preset_all"));
    assert.equal(payload.table.canWrite, false, "alice 无 pms:write");

    const page = await queryRows(alice(), "pms", "project", {});
    const names = page.rows.map((r) => r.title);
    assert.ok(names.includes("visible-proj"));
    assert.ok(!names.includes("bob-secret"));
    assert.ok(!names.includes("壳"));

    const mgrPage = await queryRows(mgr(), "pms", "project", {});
    const mgrNames = mgrPage.rows.map((r) => r.title);
    assert.ok(mgrNames.includes("bob-secret"), "ALL 范围应看到他人私密项目");
    assert.ok(!mgrNames.includes("壳"), "TODO 壳任何情况都不出现");

    // 行权限：本阶段不可编不可删
    assert.deepEqual(page.rows[0].perms, { canEdit: false, canDelete: false });
  });

  it("新建项目：alice（无 pms:write）→ 403；mgr 成功且 owner 默认本人", async () => {
    await assert.rejects(createRow(alice(), "pms", "project", { title: "无权限项目" }), (e: { status?: number }) => e.status === 403);
    const row = await createRow(mgr(), "pms", "project", { title: "新项目", properties: { sys_visibility: "PUBLIC" } });
    assert.equal(row.title, "新项目");
    assert.equal(row.properties.sys_owner, fx.ids.mgr);
    assert.match(row.code ?? "", /^PRJ/);
  });

  it("项目行的编辑 / 删除 → 501", async () => {
    await assert.rejects(updateRow(mgr(), "pms", "project", projectId, { title: "x" }), (e: { status?: number }) => e.status === 501);
    await assert.rejects(removeRows(mgr(), "pms", "project", [projectId]), (e: { status?: number }) => e.status === 501);
  });
});

describe("里程碑表", () => {
  it("创建需要项目关联；无管理权限 → 422/403；管理人可以创建与更新", async () => {
    await assert.rejects(createRow(alice(), "pms", "milestone", { title: "缺项目" }), (e: { status?: number; message?: string }) => e.status === 422 && /项目/.test(e.message ?? ""));
    // alice 是普通成员，不能建里程碑
    await assert.rejects(createRow(alice(), "pms", "milestone", { title: "M0", relations: { sys_project: [projectId] } }), (e: { status?: number }) => e.status === 422 || e.status === 403);
    const row = await createRow(mgr(), "pms", "milestone", { title: "M1", relations: { sys_project: [projectId] }, properties: { sys_dueDate: "2024-06-01" } });
    assert.equal(row.relations?.sys_project.items[0]?.id, projectId);
    assert.equal(row.perms?.canEdit, true);
    const updated = await updateRow(mgr(), "pms", "milestone", row.id, { properties: { sys_status: "DONE" } });
    assert.equal(updated.properties.sys_status, "DONE");
    // 删除 → 501
    await assert.rejects(removeRows(mgr(), "pms", "milestone", [row.id]), (e: { status?: number }) => e.status === 501);
  });

  it("里程碑可见性跟随项目范围", async () => {
    const page = await queryRows(alice(), "pms", "milestone", { scope: { projectId } });
    assert.ok(page.rows.length >= 1);
  });
});

describe("工时表", () => {
  it("协作人在独立任务上登记工时；mgr 看不到 alice 私密任务的工时", async () => {
    const row = await createRow(bob(), "pms", "timelog", { relations: { sys_task: [standaloneTaskId] }, properties: { sys_hours: 2, sys_note: "联调" } });
    assert.equal(row.properties.sys_hours, 2);
    assert.equal(row.relations?.sys_task.items[0]?.id, standaloneTaskId);
    assert.equal(row.perms?.canDelete, true, "本人登记的可删");

    const asAlice = await queryRows(alice(), "pms", "timelog", { scope: { taskId: standaloneTaskId } });
    assert.ok(asAlice.rows.some((r) => r.id === row.id));
    const asMgr = await queryRows(mgr(), "pms", "timelog", { scope: { taskId: standaloneTaskId } });
    assert.deepEqual(asMgr.rows, [], "任务不可见则工时不可见");

    // 缺任务 / 缺工时 → 422
    await assert.rejects(createRow(bob(), "pms", "timelog", { properties: { sys_hours: 1 } }), (e: { status?: number }) => e.status === 422);
    await assert.rejects(createRow(bob(), "pms", "timelog", { relations: { sys_task: [standaloneTaskId] }, properties: {} }), (e: { status?: number }) => e.status === 422);

    // 编辑 → 501；alice 是任务创建人，可删他人在其独立任务上的工时（deleteTimeLog 规则）
    await assert.rejects(updateRow(bob(), "pms", "timelog", row.id, { properties: { sys_hours: 3 } }), (e: { status?: number }) => e.status === 501);
    const del = await removeRows(alice(), "pms", "timelog", [row.id]);
    assert.deepEqual(del.deleted, [row.id]);
    const delAliceOwn = await createRow(alice(), "pms", "timelog", { relations: { sys_task: [standaloneTaskId] }, properties: { sys_hours: 1 } });
    const removed = await removeRows(alice(), "pms", "timelog", [delAliceOwn.id]);
    assert.deepEqual(removed.deleted, [delAliceOwn.id]);
  });

  it("工时表装配：字段与预置视图", async () => {
    const payload = await loadTablePayload(alice(), "pms", "timelog");
    const ids = payload.table.fields.map((f) => f.id);
    for (const f of ["sys_task", "sys_user", "sys_hours", "sys_date"]) assert.ok(ids.includes(f), `缺 ${f}`);
    assert.deepEqual(payload.views.map((v) => v.id), ["preset_all", "preset_mine"]);
  });
});

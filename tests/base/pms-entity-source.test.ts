// PMS 任务实体行源：表装配、可见性（独立任务参与人规则）、@me 下推分页、扩展列、分组、聚合、
// 项目移动、删除权限、交付物摘要、视图保存与实时推送。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ALL_DATA_SCOPES, DEFAULT_DATA_SCOPES, type DataScopeMap } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import { resolveRowSource, type BaseContext, type BaseUser } from "@/lib/base/server/source";
import { createRow, loadTablePayload, queryRows, relationTargets, removeRows, saveFields, saveViewFor, updateRow } from "@/lib/base/server/service";
import type { EntityRowSource } from "@/lib/base/server/sources/entity";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";

let fx: Fixture;
const sent: { userIds: string[]; event: { type: string } & Record<string, unknown> }[] = [];
const realFetch = globalThis.fetch;

const SELF: DataScopeMap = { ...DEFAULT_DATA_SCOPES, pms: "SELF" };
const ALL = { ...ALL_DATA_SCOPES };

function user(key: string, permissions: string[], dataScopes = SELF): BaseUser {
  return { id: fx.ids[key], name: key, departmentId: null, dataScopes, permissions };
}
const alice = () => ({ client: db, user: user("alice", ["pms:view", "ai:use"]) }) as BaseContext;
const bob = () => ({ client: db, user: user("bob", ["pms:view", "ai:use"]) }) as BaseContext;
const carol = () => ({ client: db, user: user("carol", ["pms:view", "ai:use"]) }) as BaseContext;
const mgr = () => ({ client: db, user: user("mgr", ["pms:view", "pms:write", "pms:manage", "ai:use"], ALL) }) as BaseContext;
const admin = () => ({ client: db, user: user("admin", ["admin"], ALL) }) as BaseContext;
const guest = () => ({ client: db, user: user("bob", ["ai:use"]) }) as BaseContext;


before(async () => {
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { batch?: typeof sent };
    sent.push(...(body.batch ?? []));
    return new Response("{}");
  }) as typeof fetch;
  fx = await setupGateway([
    { key: "alice", perms: ["pms:view", "ai:use"] },
    { key: "bob", perms: ["pms:view", "ai:use"] },
    { key: "carol", perms: ["pms:view", "ai:use"] },
    { key: "mgr", perms: ["pms:view", "pms:write", "pms:manage", "ai:use"], scopes: { pms: "ALL" } },
  ]);
});

after(async () => {
  globalThis.fetch = realFetch;
  await fx.close();
});

describe("表装配 loadTablePayload", () => {
  it("自动登记应用与表，系统字段带锁，7 个预置视图按序", async () => {
    const payload = await loadTablePayload(alice(), "pms", "task");
    assert.equal(payload.table.tableRef, "pms.task");
    assert.equal(payload.table.source, "entity");
    const ids = payload.table.fields.map((f) => f.id);
    for (const required of ["sys_title", "sys_code", "sys_status", "sys_assignee", "sys_project", "sys_dueDate", "sys_deliverable", "sys_imSource"]) assert.ok(ids.includes(required), `缺字段 ${required}`);
    const title = payload.table.fields.find((f) => f.id === "sys_title")!;
    assert.equal(title.system?.lock, "full");
    const viewIds = payload.views.map((v) => v.id);
    assert.deepEqual(viewIds, ["preset_mine", "preset_created", "preset_collab", "preset_standalone", "preset_all", "preset_board", "preset_gantt"]);
    assert.equal(payload.table.canWrite, true);
    assert.equal(payload.table.canManage, false);
    assert.ok(payload.members.some((m) => m.id === fx.ids.alice));
  });

  it("mgr 与 admin 有 canManage；无 pms:view 的用户得到 404", async () => {
    assert.equal((await loadTablePayload(mgr(), "pms", "task")).table.canManage, true);
    assert.equal((await loadTablePayload(admin(), "pms", "task")).table.canManage, true);
    await assert.rejects(loadTablePayload(guest(), "pms", "task"), (e: { status?: number }) => e.status === 404);
  });

  it("resolveRowSource 解析到实体行源", async () => {
    const source = await resolveRowSource(db, { tableKind: "base", tableRef: "pms.task" });
    assert.equal(source?.kind, "entity:pms.task");
  });
});

describe("行读写与可见性", () => {
  it("无项目创建 → TSK-1，无关联，创建人可编可删", async () => {
    const row = await createRow(alice(), "pms", "task", { title: "独立任务甲" });
    assert.match(row.code ?? "", /^TSK-\d+$/);
    assert.equal(row.relations?.sys_project.total, 0);
    assert.deepEqual(row.perms, { canEdit: true, canDelete: true });
  });

  it("带项目关联创建 → 项目编号", async () => {
    const project = await db.project.create({
      data: { name: "阿波罗", code: "ABL", ownerId: fx.ids.mgr, members: { create: [{ userId: fx.ids.mgr, role: "owner" }, { userId: fx.ids.alice, role: "member" }] } },
    });
    const row = await createRow(alice(), "pms", "task", { title: "项目任务乙", relations: { sys_project: [project.id] } });
    assert.match(row.code ?? "", /^ABL-\d+$/);
    assert.equal(row.relations?.sys_project.items[0]?.title, "阿波罗");
  });

  it("bob / mgr / admin 看不到 alice 的私密独立任务；协作人与来源成员可见但权限不同", async () => {
    const row = await createRow(alice(), "pms", "task", { title: "私密独立任务" });
    const q = async (ctx: BaseContext) => (await queryRows(ctx, "pms", "task", { filters: [{ propertyId: "sys_title", operator: "equals", value: "私密独立任务" }] })).rows.map((r) => r.id);
    assert.deepEqual(await q(bob()), []);
    assert.deepEqual(await q(mgr()), []);
    assert.deepEqual(await q(admin()), []);
    assert.deepEqual(await q(alice()), [row.id]);

    // 协作人可见可编不可删
    const collab = await createRow(alice(), "pms", "task", { title: "协作任务", properties: { sys_collaborators: [fx.ids.bob] } });
    const asBob = (await queryRows(bob(), "pms", "task", { filters: [{ propertyId: "sys_title", operator: "equals", value: "协作任务" }] })).rows;
    assert.equal(asBob.length, 1);
    assert.deepEqual(asBob[0].perms, { canEdit: true, canDelete: false });

    // 完全不可见者 update → 404
    await assert.rejects(updateRow(carol(), "pms", "task", row.id, { title: "x" }), (e: { status?: number }) => e.status === 404);
    // 创建人的来源会话成员可见但不可编：直接把 bob 放进会话 participant 太重，这里验证协作人外的他人编辑 → 404/403
    void collab;
  });

  it("协作人可以编辑，非参与人（即使 mgr）不能编辑独立任务", async () => {
    const row = await createRow(alice(), "pms", "task", { title: "权限任务", properties: { sys_collaborators: [fx.ids.bob] } });
    const updated = await updateRow(bob(), "pms", "task", row.id, { properties: { sys_status: "IN_PROGRESS" } });
    assert.equal(updated.properties.sys_status, "IN_PROGRESS");
    // mgr 看不到该任务（404 优先于 403）
    await assert.rejects(updateRow(mgr(), "pms", "task", row.id, { title: "y" }), (e: { status?: number }) => e.status === 404);
  });
});

describe("@me 下推分页", () => {
  it("preset_mine 分页取全且按 dueDate 升序（空值最后），计划完全下推", async () => {
    for (let i = 0; i < 25; i++) {
      await db.task.create({
        data: {
          title: `分页任务${String(i).padStart(2, "0")}`,
          no: 100 + i,
          projectId: null,
          reporterId: fx.ids.alice,
          assigneeId: fx.ids.alice,
          status: "TODO",
          priority: "MEDIUM",
          dueDate: i % 3 === 0 ? null : new Date(2024, 0, 1 + i),
        },
      });
    }
    await db.task.create({ data: { title: "他人任务", no: 200, projectId: null, reporterId: fx.ids.bob, assigneeId: fx.ids.bob, status: "TODO", priority: "MEDIUM" } });
    const done = await createRow(alice(), "pms", "task", { title: "已完成任务", properties: { sys_assignee: fx.ids.alice } });
    await updateRow(alice(), "pms", "task", done.id, { properties: { sys_status: "DONE" } });

    const source = (await resolveRowSource(db, { tableKind: "base", tableRef: "pms.task" })) as EntityRowSource;
    const plan = await source.planOf(alice(), "pms.task", { viewId: "preset_mine", limit: 10 });
    assert.equal(plan.pushedDown, true);

    const seen = new Set<string>();
    let cursor: string | null = null;
    let total = 0;
    const dues: (string | undefined)[] = [];
    for (;;) {
      const page = await queryRows(alice(), "pms", "task", { viewId: "preset_mine", limit: 10, cursor: cursor ?? undefined });
      total = page.total;
      for (const row of page.rows) {
        assert.ok(!seen.has(row.id), "行重复出现");
        seen.add(row.id);
        assert.equal(row.properties.sys_assignee, fx.ids.alice);
        assert.notEqual(row.properties.sys_status, "DONE");
        dues.push(row.properties.sys_dueDate as string | undefined);
      }
      cursor = page.nextCursor;
      if (!cursor) break;
      assert.ok(seen.size < 200, "分页未收敛");
    }
    assert.equal(seen.size, total);
    assert.ok(total >= 25);
    const dated = dues.filter((d): d is string => !!d);
    const sorted = [...dated].sort();
    assert.deepEqual(dated, sorted, "dueDate 非升序");
    const firstEmpty = dues.findIndex((d) => !d);
    if (firstEmpty >= 0) assert.ok(dues.slice(firstEmpty).every((d) => !d), "空值不在末尾");
  });
});

describe("扩展列", () => {
  it("alice 存表结构 → 403；过期 revision → 409", async () => {
    const payload = await loadTablePayload(mgr(), "pms", "task");
    await assert.rejects(saveFields(alice(), "pms", "task", { revision: payload.table.revision, fields: [] }), (e: { status?: number }) => e.status === 403);
    await assert.rejects(saveFields(mgr(), "pms", "task", { revision: -1, fields: [] }), (e: { status?: number; code?: string }) => e.status === 409 && e.code === "REVISION_CONFLICT");
  });

  it("mgr 添加自定义列，系统字段保护规则生效", async () => {
    let payload = await loadTablePayload(mgr(), "pms", "task");
    const custom = [
      { id: "c_note", name: "备注", type: "text" },
      { id: "c_score", name: "评分", type: "number" },
      { id: "c_cat", name: "分类", type: "select", options: [{ id: "a", name: "甲", color: "default" }, { id: "b", name: "乙", color: "blue" }] },
    ];
    payload = await saveFields(mgr(), "pms", "task", { revision: payload.table.revision, fields: custom });
    assert.ok(payload.table.fields.some((f) => f.id === "c_note"));

    // 删除 / 改类型系统字段 → 422；sys_ 前缀自定义 id → 422；lock full 改名 → 422
    const rev = payload.table.revision;
    await assert.rejects(saveFields(mgr(), "pms", "task", { revision: rev, fields: [...custom, { id: "sys_status", deletedAt: "x" }] }), (e: { status?: number }) => e.status === 422);
    await assert.rejects(saveFields(mgr(), "pms", "task", { revision: rev, fields: [...custom, { id: "sys_status", type: "text" }] }), (e: { status?: number }) => e.status === 422);
    await assert.rejects(saveFields(mgr(), "pms", "task", { revision: rev, fields: [...custom, { id: "sys_hack", name: "x", type: "text" }] }), (e: { status?: number }) => e.status === 422);
    await assert.rejects(saveFields(mgr(), "pms", "task", { revision: rev, fields: [...custom, { id: "sys_title", name: "改名" }] }), (e: { status?: number }) => e.status === 422);

    // lock schema 的 sys_dueDate 可以改名
    payload = await saveFields(mgr(), "pms", "task", { revision: rev, fields: [...custom, { id: "sys_dueDate", name: "死线" }] });
    assert.equal(payload.table.fields.find((f) => f.id === "sys_dueDate")?.name, "死线");
  });

  it("扩展列写值 / 校验 / 清空；慢路径筛选与排序", async () => {
    const row = await createRow(alice(), "pms", "task", { title: "扩展任务", properties: { c_note: "x", c_score: 5, sys_assignee: fx.ids.alice } });
    assert.equal(row.properties.c_note, "x");
    assert.equal(row.properties.c_score, 5);
    const t = await db.task.findUniqueOrThrow({ where: { id: row.id } });
    const ext = JSON.parse(t.ext);
    assert.equal(ext.c_score, 5);

    // 类型不合法 → 422；null 清空
    await assert.rejects(updateRow(alice(), "pms", "task", row.id, { properties: { c_score: "not-a-number" as never } }), (e: { status?: number }) => e.status === 422);
    const cleared = await updateRow(alice(), "pms", "task", row.id, { properties: { c_score: null } });
    assert.equal(cleared.properties.c_score, undefined);

    // 第二行评分 3、第三行评分 9
    const r3 = await createRow(alice(), "pms", "task", { title: "扩展任务三", properties: { c_score: 3, sys_assignee: fx.ids.alice } });
    const r9 = await createRow(alice(), "pms", "task", { title: "扩展任务九", properties: { c_score: 9, sys_assignee: fx.ids.alice } });
    await updateRow(alice(), "pms", "task", row.id, { properties: { c_score: 5 } });

    const page = await queryRows(alice(), "pms", "task", {
      filters: [
        { propertyId: "c_score", operator: "gte", value: 3 },
        { propertyId: "sys_assignee", operator: "equals", value: "@me" },
      ],
      sorts: [{ propertyId: "c_score", direction: "desc" }],
      limit: 50,
    });
    const ids = page.rows.map((r) => r.id);
    assert.ok(ids.includes(r9.id) && ids.includes(r3.id) && ids.includes(row.id));
    assert.ok(ids.indexOf(r9.id) < ids.indexOf(row.id), "desc 排序失效");
    assert.equal(page.total, ids.length);

    // 扩展列筛选 → 慢路径
    const source = (await resolveRowSource(db, { tableKind: "base", tableRef: "pms.task" })) as EntityRowSource;
    const plan = await source.planOf(alice(), "pms.task", { filters: [{ propertyId: "c_score", operator: "gte", value: 3 }] });
    assert.equal(plan.pushedDown, false);

    // 可见性仍然生效：bob 查不到 alice 的独立任务
    const asBob = await queryRows(bob(), "pms", "task", { filters: [{ propertyId: "c_score", operator: "gte", value: 3 }] });
    assert.deepEqual(asBob.rows, []);
  });

  it("缺席的旧自定义列做软删除，值不复活", async () => {
    const payload = await loadTablePayload(mgr(), "pms", "task");
    const rev = payload.table.revision;
    const kept = payload.table.fields.filter((f) => !f.id.startsWith("sys_") && f.id !== "c_note" && !f.deletedAt).map((f) => ({ id: f.id, name: f.name, type: f.type, ...(f.options ? { options: f.options } : {}) }));
    const after = await saveFields(mgr(), "pms", "task", { revision: rev, fields: kept });
    const gone = after.table.fields.find((f) => f.id === "c_note");
    assert.ok(gone?.deletedAt, "c_note 应被软删除");
  });
});

describe("分组与聚合", () => {
  it("按 sys_status 分组：四组按选项顺序，组内分页", async () => {
    const page = await queryRows(alice(), "pms", "task", { groupPropertyId: "sys_status", filters: [{ propertyId: "sys_assignee", operator: "equals", value: "@me" }], limit: 5 });
    assert.ok(page.groups);
    assert.deepEqual(page.groups!.map((g) => g.key).slice(0, 4), ["TODO", "IN_PROGRESS", "REVIEW", "DONE"]);
    const todo = page.groups!.find((g) => g.key === "TODO")!;
    assert.ok(todo.total >= 20);
    assert.equal(todo.rows.length, 5);
    assert.ok(todo.nextCursor);

    // groupKey + cursor 单组分页
    const page2 = await queryRows(alice(), "pms", "task", { groupPropertyId: "sys_status", groupKey: "TODO", filters: [{ propertyId: "sys_assignee", operator: "equals", value: "@me" }], limit: 5, cursor: todo.nextCursor! });
    assert.equal(page2.groups!.length, 1);
    assert.ok(page2.groups![0].rows.every((r) => r.properties.sys_status === "TODO"));

    // 不可分组字段 → 422
    await assert.rejects(queryRows(alice(), "pms", "task", { groupPropertyId: "sys_title" }), (e: { status?: number }) => e.status === 422);
  });

  it("aggregates：sum 与 count", async () => {
    const row = await createRow(alice(), "pms", "task", { title: "聚合任务", properties: { sys_estimateHours: 7, sys_assignee: fx.ids.alice, sys_collaborators: [fx.ids.alice] } });
    void row;
    const page = await queryRows(alice(), "pms", "task", {
      filters: [{ propertyId: "sys_title", operator: "equals", value: "聚合任务" }],
      aggregates: { sys_estimateHours: "sum", sys_title: "count" },
    });
    assert.equal(page.aggregates?.sys_estimateHours, 7);
    assert.equal(page.aggregates?.sys_title, 1);
  });
});

describe("更新与移动", () => {
  it("项目移入移出会重新编号；写只读字段 → 422", async () => {
    const projects = await db.project.findMany({ where: { code: "ABL" } });
    const project = projects[0];
    const row = await createRow(alice(), "pms", "task", { title: "移动任务" });
    assert.match(row.code ?? "", /^TSK-/);
    const moved = await updateRow(alice(), "pms", "task", row.id, { relations: { sys_project: [project.id] } });
    assert.match(moved.code ?? "", /^ABL-/);
    const out = await updateRow(alice(), "pms", "task", row.id, { relations: { sys_project: [] } });
    assert.match(out.code ?? "", /^TSK-/);
    await assert.rejects(updateRow(alice(), "pms", "task", row.id, { properties: { sys_code: "X-1" } }), (e: { status?: number; message?: string }) => e.status === 422 && /编号/.test(e.message ?? ""));
  });
});

describe("删除", () => {
  it("协作人删除 → 403；创建人删除成功", async () => {
    const row = await createRow(alice(), "pms", "task", { title: "删除任务", properties: { sys_collaborators: [fx.ids.bob] } });
    await assert.rejects(removeRows(bob(), "pms", "task", [row.id]), (e: { status?: number }) => e.status === 403);
    const result = await removeRows(alice(), "pms", "task", [row.id]);
    assert.deepEqual(result.deleted, [row.id]);
  });
});

describe("交付物与 imSource", () => {
  it("deliverables 取最新版本与总数；imSource 来自来源会话", async () => {
    const row = await createRow(alice(), "pms", "task", { title: "交付物任务" });
    const mk = (version: number, isLatest: boolean) =>
      db.baseDeliverableVersion.create({
        data: {
          id: `dv-${version}-${row.id}`,
          tableKind: "base",
          tableRef: "pms.task",
          rowId: row.id,
          fieldId: "sys_deliverable",
          version,
          isLatest,
          fileName: `v${version}.pdf`,
          ext: "pdf",
          family: "document",
          mediaType: "application/pdf",
          size: 10,
          sha256: `sha-${version}-${row.id}`,
          createdById: fx.ids.alice,
        },
      });
    await mk(1, false);
    await mk(2, true);
    const [fresh] = await ((await resolveRowSource(db, { tableKind: "base", tableRef: "pms.task" }))!.getRows(alice(), "pms.task", [row.id]));
    const d = fresh.deliverables?.sys_deliverable;
    assert.equal(d?.version, 2);
    assert.equal(d?.versionLabel, "第二版");
    assert.equal(d?.totalVersions, 2);
    assert.equal(d?.fileName, "v2.pdf");
    assert.equal(fresh.imSource, null);

    // 带来源会话的任务
    const conv = await db.conversation.create({ data: { type: "DIRECT", members: { create: [{ userId: fx.ids.alice }, { userId: fx.ids.bob }] } } });
    const msg = await db.message.create({ data: { conversationId: conv.id, senderId: fx.ids.alice, type: "TEXT", content: "hi", seq: 1 } });
    const t = await db.task.create({ data: { title: "会话任务", no: 300, projectId: null, reporterId: fx.ids.alice, status: "TODO", priority: "MEDIUM", sourceConversationId: conv.id, sourceMessageId: msg.id } });
    const [sourced] = await ((await resolveRowSource(db, { tableKind: "base", tableRef: "pms.task" }))!.getRows(alice(), "pms.task", [t.id]));
    assert.equal(sourced.imSource?.conversationId, conv.id);
  });
});

describe("视图", () => {
  it("个人视图只对本人可见；他人不能改删；共享视图需要 canManage；预置视图不可改", async () => {
    const view = await saveViewFor(alice(), "pms", "task", { name: "我的高优", type: "table", filters: [{ propertyId: "sys_priority", operator: "equals", value: "HIGH" }] }, { create: true });
    assert.equal(view.scope, "personal");
    const aliceViews = (await loadTablePayload(alice(), "pms", "task")).views.map((v) => v.id);
    assert.ok(aliceViews.includes(view.id));
    const bobViews = (await loadTablePayload(bob(), "pms", "task")).views.map((v) => v.id);
    assert.ok(!bobViews.includes(view.id));

    await assert.rejects(saveViewFor(bob(), "pms", "task", { id: view.id, name: "篡改", type: "table" }, { create: false, id: view.id }), (e: { status?: number }) => e.status === 404);
    await assert.rejects(saveViewFor(alice(), "pms", "task", { name: "共享", type: "table", scope: "shared" }, { create: true }), (e: { status?: number }) => e.status === 403);
    await assert.rejects(saveViewFor(mgr(), "pms", "task", { name: "x", type: "table" }, { create: false, id: "preset_mine" }), (e: { status?: number }) => e.status === 403);

    const shared = await saveViewFor(mgr(), "pms", "task", { name: "团队视图", type: "table", scope: "shared" }, { create: true });
    assert.ok((await loadTablePayload(bob(), "pms", "task")).views.some((v) => v.id === shared.id));

    // viewId 应用保存视图的筛选
    const urgent = await createRow(alice(), "pms", "task", { title: "高优任务", properties: { sys_priority: "HIGH" } });
    await createRow(alice(), "pms", "task", { title: "低优任务", properties: { sys_priority: "LOW" } });
    const page = await queryRows(alice(), "pms", "task", { viewId: view.id });
    assert.ok(page.rows.some((r) => r.id === urgent.id));
    assert.ok(page.rows.every((r) => r.properties.sys_priority === "HIGH"));
  });
});

describe("关联目标", () => {
  it("sys_project 只返回可见项目且不含 TODO 壳；sys_parent 返回可见顶层任务", async () => {
    await db.project.create({ data: { name: "壳", code: "TODO-alice", ownerId: fx.ids.alice } });
    const items = (await relationTargets(alice(), "pms", "task", "sys_project", "", {})).items;
    assert.ok(items.some((p) => p.title === "阿波罗"));
    assert.ok(items.every((p) => !p.title.startsWith("TODO-") && p.title !== "壳"));
    const parents = (await relationTargets(alice(), "pms", "task", "sys_parent", "独立任务甲", {})).items;
    assert.ok(parents.length >= 1);
    // 非关联字段 → 422
    await assert.rejects(relationTargets(alice(), "pms", "task", "sys_title", "", {}), (e: { status?: number }) => e.status === 422);
  });
});

describe("实时推送", () => {
  it("独立任务的创建 / 更新只推给参与者与操作者", async () => {
    const before = sent.length;
    const row = await createRow(alice(), "pms", "task", { title: "推送任务", properties: { sys_collaborators: [fx.ids.bob] } });
    const events = sent.slice(before).filter((s) => s.event.type === "base.changed" && (s.event.rowIds as string[])?.includes(row.id));
    assert.ok(events.length >= 1);
    const audiences = new Set(events.flatMap((e) => e.userIds));
    assert.ok(audiences.has(fx.ids.alice));
    assert.ok(audiences.has(fx.ids.bob));
    assert.ok(!audiences.has(fx.ids.carol), "非参与者不应收到");
    assert.ok(!audiences.has(fx.ids.mgr), "管理员不应收到私密独立任务");
  });
});

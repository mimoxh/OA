// 任务拖拽排序的服务端契约：相邻插入、重编号、筛选下的隐藏任务、改状态与定位同一事务、权限与归属、并发和实时推送。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { ALL_DATA_SCOPES, DEFAULT_DATA_SCOPES, type DataScopeMap } from "@/lib/auth/data-scope";
import type { RowPatch, RowPosition } from "@/lib/base/core/types";
import type { BaseContext } from "@/lib/base/server/source";
import { queryRows, updateRow } from "@/lib/base/server/service";
import { db } from "@/lib/db";
import * as pms from "@/lib/pms/service";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";

let fx: Fixture;
const sent: { userIds: string[]; event: { type: string; rowIds?: string[] } }[] = [];
const realFetch = globalThis.fetch;
const SELF: DataScopeMap = { ...DEFAULT_DATA_SCOPES, pms: "SELF" };
const ctxOf = (key: string, permissions = ["pms:view"], dataScopes = SELF) =>
  ({ client: db, user: { id: fx.ids[key], name: key, departmentId: null, dataScopes, permissions } }) as BaseContext;
const alice = () => ctxOf("alice");
const bob = () => ctxOf("bob");
const carol = () => ctxOf("carol");
const mgr = () => ctxOf("mgr", ["pms:view", "pms:manage"], { ...ALL_DATA_SCOPES });

let seq = 0;
async function newProject(): Promise<string> {
  const p = await db.project.create({
    data: {
      name: `排序项目${++seq}`,
      code: `ORD${seq}`,
      ownerId: fx.ids.mgr,
      visibility: "PUBLIC",
      members: { create: [{ userId: fx.ids.mgr, role: "owner" }, { userId: fx.ids.alice, role: "member" }, { userId: fx.ids.bob, role: "viewer" }] },
    },
  });
  return p.id;
}
const OLD = new Date("2020-01-01T00:00:00.000Z");
async function seed(projectId: string | null, orders: number[], extra: Record<string, unknown> = {}): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, sortOrder] of orders.entries()) {
    const t = await db.task.create({
      data: { title: `任务${i}`, no: ++seq + 1000, projectId, reporterId: fx.ids.alice, status: "TODO", priority: "MEDIUM", sortOrder, createdAt: new Date(OLD.getTime() + i * 1000), updatedAt: OLD, ...extra },
    });
    ids.push(t.id);
  }
  return ids;
}
const ORDER = [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }, { id: "asc" as const }];
const orderOf = async (projectId: string | null) => (await db.task.findMany({ where: { projectId }, orderBy: ORDER, select: { id: true } })).map((t) => t.id);
const orders = async (ids: string[]) => Promise.all(ids.map(async (id) => (await db.task.findUniqueOrThrow({ where: { id } })).sortOrder));
const at = (anchorId: string, place: "before" | "after"): RowPosition => ({ anchorId, place });
const move = (ctx: BaseContext, id: string, position: RowPosition, patch: RowPatch = {}) => updateRow(ctx, "pms", "task", id, { ...patch, position });
const status = (code: number, message?: RegExp) => (e: { status?: number; message?: string }) => e.status === code && (!message || message.test(e.message ?? ""));
const baseEvents = () => sent.filter((s) => s.event.type === "base.changed");

before(async () => {
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(...((JSON.parse(String(init?.body ?? "{}")) as { batch?: typeof sent }).batch ?? []));
    return new Response("{}");
  }) as typeof fetch;
  fx = await setupGateway([
    { key: "alice", perms: ["pms:view"] },
    { key: "bob", perms: ["pms:view"] },
    { key: "carol", perms: ["pms:view"] },
    { key: "mgr", perms: ["pms:view", "pms:manage"], scopes: { pms: "ALL" } },
  ]);
});
beforeEach(async () => {
  await db.task.deleteMany({ where: { projectId: null } });
  sent.length = 0;
});
after(async () => {
  globalThis.fetch = realFetch;
  await fx.close();
});

describe("同一项目内的位置", () => {
  it("插到前 / 后 / 首 / 尾，只写被移动的任务", async () => {
    const pid = await newProject();
    const [a, b, c, d] = await seed(pid, [1000, 2000, 3000, 4000]);
    const row = await move(alice(), d, at(b, "before"));
    assert.equal(row.sortOrder, 1500);
    assert.deepEqual(await orderOf(pid), [a, d, b, c]);
    await move(alice(), a, at(b, "after"));
    assert.deepEqual(await orderOf(pid), [d, b, a, c]);
    await move(alice(), c, at(d, "before"));
    assert.deepEqual(await orderOf(pid), [c, d, b, a]);
    await move(alice(), d, at(a, "after"));
    assert.deepEqual(await orderOf(pid), [c, b, a, d]);
    assert.deepEqual(await orders([b]), [2000], "没被移动的任务不变");
  });

  it("相邻同值：按当前显示顺序重编号后再插入", async () => {
    const pid = await newProject();
    const [a, b, c, d] = await seed(pid, [1000, 1000, 1000, 1000]);
    await move(alice(), d, at(a, "after"));
    assert.deepEqual(await orderOf(pid), [a, d, b, c]);
    assert.deepEqual(await orders([a, b, c]), [1000, 2000, 3000]);
  });

  it("在同一处反复插入：间隔用尽时重编号，顺序始终正确", async () => {
    const pid = await newProject();
    const ids = await seed(pid, [1000, 2000, 3000, 4000]);
    const [a] = ids;
    let expected = [...ids];
    for (let i = 0; i < 60; i++) {
      const last = expected.at(-1)!;
      await move(alice(), last, at(a, "after"));
      expected = [a, last, ...expected.filter((id) => id !== a && id !== last)];
      assert.deepEqual(await orderOf(pid), expected, `第 ${i + 1} 次`);
    }
    assert.ok(baseEvents().some((e) => e.event.rowIds?.length === 0), "期间至少重编号一次");
    assert.equal(new Set(await orders(ids)).size, ids.length);
  });

  it("筛选后拖动：看不到的任务之间相对顺序不变", async () => {
    const pid = await newProject();
    const [a, b, c, d, e] = await seed(pid, [1000, 2000, 3000, 4000, 5000]);
    await db.task.updateMany({ where: { id: { in: [b, d] } }, data: { status: "DONE" } });
    const page = await queryRows(alice(), "pms", "task", { scope: { projectId: pid }, filters: [{ propertyId: "sys_status", operator: "equals", value: "TODO" }] });
    assert.deepEqual(page.rows.map((r) => r.id), [a, c, e]);
    await move(alice(), e, at(a, "after"));
    assert.deepEqual(await orderOf(pid), [a, e, b, c, d]);
  });

  it("纯排序不改更新时间、不写动态、不发通知", async () => {
    const pid = await newProject();
    const [a, , c] = await seed(pid, [1000, 2000, 3000]);
    const logs = await db.auditLog.count();
    const notices = await db.notification.count();
    const row = await move(alice(), c, at(a, "before"));
    assert.equal(row.updatedAt, OLD.toISOString());
    assert.equal(await db.auditLog.count(), logs);
    assert.equal(await db.notification.count(), notices);
  });

  it("已经在目标位置：不写库", async () => {
    const pid = await newProject();
    const [a, b] = await seed(pid, [1000, 2000, 3000]);
    await move(alice(), b, at(a, "after"));
    assert.deepEqual(await orders([b]), [2000]);
  });
});

describe("改状态并定位", () => {
  it("同一事务：完成时间、动态、通知各一次，位置按落点而不是末尾", async () => {
    const pid = await newProject();
    const [a, b, c] = await seed(pid, [1000, 2000, 3000], { reporterId: fx.ids.mgr });
    const logs = await db.auditLog.count({ where: { entityId: c } });
    const notices = await db.notification.count({ where: { userId: fx.ids.mgr } });
    const row = await move(alice(), c, at(a, "after"), { properties: { sys_status: "DONE" } });
    assert.equal(row.properties.sys_status, "DONE");
    assert.ok(row.properties.sys_completedAt);
    assert.deepEqual(await orderOf(pid), [a, c, b]);
    assert.equal(await db.auditLog.count({ where: { entityId: c } }), logs + 1);
    assert.equal(await db.notification.count({ where: { userId: fx.ids.mgr } }), notices + 1);
  });

  it("定位失败时状态一起回滚，不留动态和通知，也不推送", async () => {
    const pid = await newProject();
    const other = await newProject();
    const [a] = await seed(pid, [1000], { reporterId: fx.ids.mgr });
    const [x] = await seed(other, [1000]);
    const logs = await db.auditLog.count();
    const notices = await db.notification.count();
    await assert.rejects(move(alice(), a, at(x, "after"), { properties: { sys_status: "DONE" } }), status(422, /跨项目/));
    const t = await db.task.findUniqueOrThrow({ where: { id: a } });
    assert.deepEqual([t.status, t.completedAt, t.sortOrder], ["TODO", null, 1000]);
    assert.equal(await db.auditLog.count(), logs);
    assert.equal(await db.notification.count(), notices);
    assert.equal(baseEvents().length, 0);
  });

  it("新建和改状态都排到整个项目的末尾", async () => {
    const pid = await newProject();
    const [a, b] = await seed(pid, [9000, 1000]);
    await db.task.update({ where: { id: a }, data: { status: "DONE" } });
    const actor = alice().user;
    const created = await db.$transaction((tx) => pms.createTask(tx, actor, pid, { title: "新任务" }));
    assert.equal(created.sortOrder, 10_000);
    const { after: moved } = await db.$transaction((tx) => pms.updateTask(tx, actor, b, { status: "IN_PROGRESS" }));
    assert.equal(moved.sortOrder, 11_000);
  });
});

describe("权限与归属", () => {
  it("只读成员、非成员、目标不可用一律拒绝且不写库", async () => {
    const pid = await newProject();
    const [a, b] = await seed(pid, [1000, 2000]);
    await assert.rejects(move(bob(), b, at(a, "before")), status(403));
    await assert.rejects(move(carol(), b, at(a, "before")), (e: { status?: number }) => e.status === 403 || e.status === 404);
    await assert.rejects(move(alice(), a, at(a, "after")), status(422));
    await assert.rejects(move(alice(), a, at("gone", "after")), (e: { status?: number; code?: string }) => e.status === 409 && e.code === "ROW_ANCHOR_GONE");
    assert.deepEqual(await orders([a, b]), [1000, 2000]);
  });

  it("跨项目、项目任务与独立任务之间：422 且双方不变", async () => {
    const [p1, p2] = [await newProject(), await newProject()];
    const [a] = await seed(p1, [1000]);
    const [x] = await seed(p2, [2000]);
    const [s] = await seed(null, [3000]);
    for (const [id, anchor] of [[a, x], [x, a], [a, s], [s, a]]) await assert.rejects(move(alice(), id, at(anchor, "after")), status(422, /暂不支持跨项目调整顺序/));
    assert.deepEqual(await orders([a, x, s]), [1000, 2000, 3000]);
  });

  it("独立任务：都可编辑才能排；别人的私密任务当作不存在", async () => {
    const [a, b, c] = await seed(null, [1000, 2000, 3000]);
    const [hidden] = await seed(null, [1500], { reporterId: fx.ids.carol });
    await move(alice(), c, at(a, "after"));
    assert.deepEqual((await orderOf(null)).filter((id) => id !== hidden), [a, c, b]);
    await assert.rejects(move(alice(), a, at(hidden, "after")), status(409));
    await assert.rejects(move(mgr(), a, at(b, "after")), status(404));
  });

  it("独立任务重编号不打乱别人的顺序，并通知受影响的人", async () => {
    const mine = await seed(null, [1000, 1000, 1000]);
    const theirs = await seed(null, [1000, 1000], { reporterId: fx.ids.carol });
    await move(alice(), mine[2], at(mine[0], "after"));
    const all = await orderOf(null);
    assert.deepEqual(all.filter((id) => mine.includes(id)), [mine[0], mine[2], mine[1]]);
    assert.deepEqual(all.filter((id) => theirs.includes(id)), theirs);
    const [event] = baseEvents();
    assert.deepEqual(event.event.rowIds, []);
    assert.ok(event.userIds.includes(fx.ids.carol) && event.userIds.includes(fx.ids.alice));
  });

  it("位置格式不对、非任务表：422", async () => {
    const pid = await newProject();
    const [a, b] = await seed(pid, [1000, 2000]);
    for (const bad of [null, "x", {}, { anchorId: b }, { anchorId: "", place: "after" }, { anchorId: b, place: "inside" }])
      await assert.rejects(updateRow(alice(), "pms", "task", a, { position: bad } as unknown as RowPatch), status(422));
    await assert.rejects(updateRow(mgr(), "pms", "project", pid, { position: at("x", "after") }), status(422));
  });
});

describe("并发与实时", () => {
  it("并发移动不丢失、顺序值唯一", async () => {
    const pid = await newProject();
    const ids = await seed(pid, [1000, 1000, 1000, 1000, 1000, 1000]);
    await Promise.all(ids.slice(1).map((id, i) => move(i % 2 ? alice() : mgr(), id, at(ids[0], i % 2 ? "before" : "after"))));
    const result = await orderOf(pid);
    assert.deepEqual([...result].sort(), [...ids].sort());
    const pivot = result.indexOf(ids[0]);
    assert.deepEqual(new Set(result.slice(0, pivot)), new Set([ids[2], ids[4]]));
    assert.equal(new Set(await orders(ids)).size, ids.length);
  });

  it("普通移动推送这一行；重编号推送整表刷新", async () => {
    const pid = await newProject();
    const [a, b, c] = await seed(pid, [1000, 2000, 2000]);
    await move(alice(), b, at(a, "before"));
    assert.deepEqual(baseEvents().map((e) => e.event.rowIds), [[b]]);
    assert.ok(baseEvents()[0].userIds.includes(fx.ids.bob), "只读成员也收到");
    sent.length = 0;
    await db.task.update({ where: { id: c }, data: { sortOrder: 1000 } });
    await move(alice(), b, at(a, "after"));
    assert.deepEqual(baseEvents().map((e) => e.event.rowIds), [[]]);
  });
});

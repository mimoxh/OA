// 项目任务的负责人 / 协作者指派权限：仅项目管理者可安排负责人；仅负责人或项目管理者可管理协作者。
// 独立任务（projectId 为空）保持既有参与人规则不变。越权一律抛 PmsForbiddenError（403）并在事务外落 denied 审计。

import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { getEnabledAppKeys } from "@/lib/apps-store";
import { PmsForbiddenError } from "@/lib/pms/access";
import * as pms from "@/lib/pms/service";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";

// 与服务端 Base 路由同形：只替换登录态，经 guardBaseApi → service → pms-task 适配器真实执行
let routeUser: { id: string; name: string; departmentId: null; dataScopes: Record<string, string>; permissions: string[] } | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = {
  id: dalPath,
  filename: dalPath,
  loaded: true,
  exports: {
    getCurrentUser: async () => routeUser,
    getEnabledApps: async () => getEnabledAppKeys(db),
    isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
    can: (u: { permissions: string[] }, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
  },
} as unknown as NodeJS.Module;

let f: Fixture;
const ids: Record<string, string> = {};
const actor = async (key: string) => (await f.ctx(key)).user;

/** 与服务端 Server Action 相同的调用形状：事务内服务调用 + 事务外越权审计 */
const txCreate = (user: Awaited<ReturnType<typeof actor>>, projectId: string | null, input: pms.TaskInput) =>
  pms.withPmsDenialAudit(user, () => db.$transaction((tx) => pms.createTask(tx, user, projectId, input)));
const txUpdate = (user: Awaited<ReturnType<typeof actor>>, taskId: string, input: pms.TaskInput) =>
  pms.withPmsDenialAudit(user, () => db.$transaction((tx) => pms.updateTask(tx, user, taskId, input)));

const deniedAudits = (entityId: string) => db.auditLog.findMany({ where: { entityType: "task", entityId, action: "denied" } });

async function expectForbidden(fn: () => Promise<unknown>, message: RegExp | string) {
  let caught: unknown = null;
  try {
    await fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof PmsForbiddenError, `预期 PmsForbiddenError，实际：${String(caught)}`);
  assert.equal(caught.status, 403);
  assert.equal(caught.code, "forbidden");
  if (message instanceof RegExp) assert.match(caught.message, message);
  else assert.equal(caught.message, message);
  return caught;
}

before(async () => {
  f = await setupGateway([
    { key: "owner", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "assignee", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "member", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "mgr", perms: ["pms:view", "pms:manage", "ai:use"], scopes: { pms: "ALL" } },
  ]);
  Object.assign(ids, f.ids);
  const project = await db.project.create({
    data: {
      code: "P-ACL",
      name: "指派权限项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: {
        create: [
          { userId: ids.owner, role: "owner" },
          { userId: ids.assignee, role: "member" },
          { userId: ids.member, role: "member" },
        ],
      },
    },
  });
  ids.project = project.id;
  // 管理者预建一个无负责人任务与一个负责人为 assignee 的任务
  const owner = await actor("owner");
  ids.openTask = (await pms.createTask(db, owner, ids.project, { title: "待指派任务" })).id;
  ids.assignedTask = (await pms.createTask(db, owner, ids.project, { title: "已有负责人任务", assigneeId: ids.assignee })).id;
});

after(() => f.close());

describe("创建任务：负责人指派", () => {
  it("普通成员创建项目任务携带负责人（他人）→ 403 + denied 审计", async () => {
    const member = await actor("member");
    await expectForbidden(() => txCreate(member, ids.project, { title: "越权指派", assigneeId: ids.owner }), "仅项目管理者可安排任务负责人");
    const rows = await deniedAudits(ids.project);
    assert.equal(rows.length, 1);
    assert.match(rows[0].detail ?? "", /越权拦截/);
    assert.equal(rows[0].userId, ids.member);
  });

  it("普通成员创建项目任务把负责人设为自己 → 成功（v5 #5：负责人只能是自己或留空）", async () => {
    const member = await actor("member");
    const t = await txCreate(member, ids.project, { title: "成员自指派", assigneeId: ids.member });
    assert.equal(t.assigneeId, ids.member);
    await db.task.delete({ where: { id: t.id } });
  });

  it("普通成员创建项目任务不携带负责人 → 成功且未指派", async () => {
    const member = await actor("member");
    const t = await txCreate(member, ids.project, { title: "普通成员新建" });
    assert.equal(t.assigneeId, null);
    assert.equal(t.projectId, ids.project);
    ids.memberTask = t.id;
  });

  it("项目管理者（owner）创建携带负责人 → 成功", async () => {
    const owner = await actor("owner");
    const t = await txCreate(owner, ids.project, { title: "管理者指派", assigneeId: ids.member });
    assert.equal(t.assigneeId, ids.member);
  });

  it("pms:manage 用户创建携带负责人 → 成功", async () => {
    const mgr = await actor("mgr");
    const t = await txCreate(mgr, ids.project, { title: "管理员指派", assigneeId: ids.member });
    assert.equal(t.assigneeId, ids.member);
  });
});

describe("创建任务：协作者", () => {
  it("普通成员创建项目任务携带协作者 → 403 + denied 审计", async () => {
    const member = await actor("member");
    const before = (await deniedAudits(ids.project)).length;
    await expectForbidden(() => txCreate(member, ids.project, { title: "越权协作", collaboratorIds: [ids.owner] }), "仅任务负责人或项目管理者可管理协作者");
    assert.ok((await deniedAudits(ids.project)).length > before);
  });

  it("管理者创建携带协作者 → 成功", async () => {
    const owner = await actor("owner");
    const t = await txCreate(owner, ids.project, { title: "管理者协作", collaboratorIds: [ids.member] });
    assert.equal((await db.taskCollaborator.findMany({ where: { taskId: t.id } })).length, 1);
  });
});

describe("更新任务：负责人变更", () => {
  it("普通成员变更负责人 → 403 + denied 审计", async () => {
    const member = await actor("member");
    await expectForbidden(() => txUpdate(member, ids.openTask, { assigneeId: ids.member }), "仅项目管理者可安排任务负责人");
    const rows = await deniedAudits(ids.openTask);
    assert.equal(rows.length, 1);
    assert.match(rows[0].detail ?? "", /越权拦截/);
  });

  it("普通成员清除负责人 → 403", async () => {
    const member = await actor("member");
    await expectForbidden(() => txUpdate(member, ids.assignedTask, { assigneeId: null }), "仅项目管理者可安排任务负责人");
  });

  it("普通成员提交与现状相同的负责人 → 无操作放行", async () => {
    const member = await actor("member");
    const { after: a } = await txUpdate(member, ids.assignedTask, { assigneeId: ids.assignee });
    assert.equal(a.assigneeId, ids.assignee);
  });

  it("任务负责人本人也不能变更负责人 → 403", async () => {
    const assignee = await actor("assignee");
    await expectForbidden(() => txUpdate(assignee, ids.assignedTask, { assigneeId: ids.member }), "仅项目管理者可安排任务负责人");
  });

  it("管理者变更 / 清除负责人 → 成功", async () => {
    const owner = await actor("owner");
    const { after: a1 } = await txUpdate(owner, ids.openTask, { assigneeId: ids.member });
    assert.equal(a1.assigneeId, ids.member);
    const { after: a2 } = await txUpdate(owner, ids.openTask, { assigneeId: null });
    assert.equal(a2.assigneeId, null);
  });
});

describe("更新任务：协作者管理", () => {
  it("既非负责人也非管理者添加协作者 → 403 + denied 审计", async () => {
    const member = await actor("member");
    await expectForbidden(() => txUpdate(member, ids.assignedTask, { collaboratorIds: [ids.member] }), "仅任务负责人或项目管理者可管理协作者");
    const rows = await deniedAudits(ids.assignedTask);
    assert.ok(rows.length >= 1);
    assert.match(rows[rows.length - 1].detail ?? "", /协作者/);
  });

  it("既非负责人也非管理者提交相同协作者集合 → 无操作放行", async () => {
    const owner = await actor("owner");
    const member = await actor("member");
    // 先把协作者设为 member（由管理者操作）
    await txUpdate(owner, ids.assignedTask, { collaboratorIds: [ids.member] });
    const { after: a } = await txUpdate(member, ids.assignedTask, { collaboratorIds: [ids.member] });
    assert.ok(a);
    // 清理
    await txUpdate(owner, ids.assignedTask, { collaboratorIds: [] });
  });

  it("任务负责人添加 / 移除协作者 → 成功", async () => {
    const assignee = await actor("assignee");
    const { after: a1 } = await txUpdate(assignee, ids.assignedTask, { collaboratorIds: [ids.member] });
    assert.ok(a1);
    assert.deepEqual((await db.taskCollaborator.findMany({ where: { taskId: ids.assignedTask } })).map((c) => c.userId), [ids.member]);
    await txUpdate(assignee, ids.assignedTask, { collaboratorIds: [] });
    assert.equal((await db.taskCollaborator.findMany({ where: { taskId: ids.assignedTask } })).length, 0);
  });

  it("管理者添加 / 移除协作者 → 成功", async () => {
    const mgr = await actor("mgr");
    await txUpdate(mgr, ids.assignedTask, { collaboratorIds: [ids.member] });
    assert.equal((await db.taskCollaborator.findMany({ where: { taskId: ids.assignedTask } })).length, 1);
    await txUpdate(mgr, ids.assignedTask, { collaboratorIds: [] });
  });
});

describe("独立任务：保持既有行为", () => {
  it("创建人设置负责人与协作人 → 成功（无项目权限概念）", async () => {
    const member = await actor("member");
    const t = await txCreate(member, null, { title: "独立任务", assigneeId: ids.member, collaboratorIds: [ids.owner] });
    assert.equal(t.projectId, null);
    assert.equal(t.assigneeId, ids.member);
    assert.equal((await db.taskCollaborator.findMany({ where: { taskId: t.id } })).length, 1);
    // 负责人可继续管理协作者
    const { after: a } = await txUpdate(member, t.id, { collaboratorIds: [] });
    assert.ok(a);
  });
});

describe("Base 行写路径（/api/base/pms/task）", () => {
  it("普通成员经真实路由改 sys_assignee → HTTP 403 + denied 审计", async () => {
    const member = await actor("member");
    routeUser = { id: member.id, name: member.name, departmentId: null, dataScopes: { ...(member.dataScopes as Record<string, string>) }, permissions: [...member.permissions] };
    const { PATCH } = await import("@/app/api/base/[app]/[table]/rows/[rowId]/route");
    const res = await PATCH(
      new Request("http://oa.test/api/base/pms/task/rows/" + ids.assignedTask, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ properties: { sys_assignee: ids.member } }),
      }),
      { params: Promise.resolve({ app: "pms", table: "task", rowId: ids.assignedTask }) },
    );
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.match(body.error, /仅项目管理者可安排任务负责人/);
    const rows = await db.auditLog.findMany({ where: { entityType: "task", entityId: ids.assignedTask, action: "denied" } });
    assert.ok(rows.length >= 1, "越权审计已落库");

    // 对照：管理者经同一路径 → 200
    const mgr = await actor("mgr");
    routeUser = { id: mgr.id, name: mgr.name, departmentId: null, dataScopes: { ...(mgr.dataScopes as Record<string, string>) }, permissions: [...mgr.permissions] };
    const ok = await PATCH(
      new Request("http://oa.test/api/base/pms/task/rows/" + ids.assignedTask, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ properties: { sys_assignee: ids.member } }),
      }),
      { params: Promise.resolve({ app: "pms", table: "task", rowId: ids.assignedTask }) },
    );
    assert.equal(ok.status, 200);
    routeUser = null;
  });
});

describe("QA round 1：Base 行写越权审计（PmsForbiddenError 不被吞）", () => {
  it("createRow 指派他人为负责人、updateRow 改负责人/协作者、Base 移入项目 → 各 403 且恰好新增一条 denied 审计", async () => {
    const member = await actor("member");
    const ctx = { client: db, user: member };
    const base = await import("@/lib/base/server/service");

    const countDenied = (entityId: string) => db.auditLog.count({ where: { entityType: "task", entityId, action: "denied" } });
    const projectDeniedBefore = await countDenied(ids.project);
    await assert.rejects(
      base.createRow(ctx, "pms", "task", {
        title: "Base 越权负责人",
        properties: { sys_assignee: ids.owner },
        relations: { sys_project: [ids.project] },
      }),
      (e: unknown) => e instanceof PmsForbiddenError && e.message === "仅项目管理者可安排任务负责人",
    );
    assert.equal(await countDenied(ids.project), projectDeniedBefore + 1, "createRow 负责人越权恰好一条审计");

    const assigneeBefore = await countDenied(ids.assignedTask);
    await assert.rejects(
      base.updateRow(ctx, "pms", "task", ids.assignedTask, { properties: { sys_assignee: ids.owner } }),
      (e: unknown) => e instanceof PmsForbiddenError && e.message === "仅项目管理者可安排任务负责人",
    );
    assert.equal(await countDenied(ids.assignedTask), assigneeBefore + 1, "updateRow 负责人越权恰好一条审计");

    // 上一个对照用例会把 assignedTask 的负责人改为 member；协作者管理对负责人合法，
    // 这里另建一个负责人为 assignee 的任务，确保 member 既非负责人也非项目管理者。
    const owner = await actor("owner");
    const collabTask = await pms.createTask(db, owner, ids.project, { title: "Base 协作者越权目标", assigneeId: ids.assignee });
    const collabBefore = await countDenied(collabTask.id);
    await assert.rejects(
      base.updateRow(ctx, "pms", "task", collabTask.id, { properties: { sys_collaborators: [ids.member] } }),
      (e: unknown) => e instanceof PmsForbiddenError && e.message === "仅任务负责人或项目管理者可管理协作者",
    );
    assert.equal(await countDenied(collabTask.id), collabBefore + 1, "updateRow 协作者越权恰好一条审计");

    const movingTask = await db.task.create({
      data: { projectId: null, no: 9001, title: "Base 越权移入项目", status: "TODO", priority: "MEDIUM", assigneeId: ids.member, reporterId: ids.member },
    });
    const moveBefore = await countDenied(movingTask.id);
    await assert.rejects(
      base.updateRow(ctx, "pms", "task", movingTask.id, { relations: { sys_project: [ids.project] } }),
      (e: unknown) => e instanceof PmsForbiddenError && e.message === "仅项目管理者可安排任务负责人",
    );
    assert.equal(await countDenied(movingTask.id), moveBefore + 1, "Base 移入项目越权恰好一条审计");
    const unchanged = await db.task.findUniqueOrThrow({ where: { id: movingTask.id } });
    assert.equal(unchanged.projectId, null);
    assert.equal(unchanged.assigneeId, ids.member);
  });
});

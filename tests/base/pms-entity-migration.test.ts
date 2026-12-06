// 遗留个人待办迁移钩子：第一次访问 pms 表时，TODO-<owner> 壳项目里的任务应迁成独立任务（TSK-n），壳项目删除。
// 迁移每进程只触发一次，所以单独一个测试文件。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import type { BaseContext, BaseUser } from "@/lib/base/server/source";
import { loadTablePayload, queryRows } from "@/lib/base/server/service";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";

let fx: Fixture;
const realFetch = globalThis.fetch;

before(async () => {
  globalThis.fetch = (async () => new Response("{}")) as typeof fetch;
  fx = await setupGateway([{ key: "alice", perms: ["pms:view", "ai:use"] }]);
  // 遗留结构：TODO-<aliceId> 壳项目 + 其中的任务
  const shell = await db.project.create({
    data: { name: "个人待办", code: `TODO-${fx.ids.alice}`, ownerId: fx.ids.alice, members: { create: [{ userId: fx.ids.alice, role: "owner" }] } },
  });
  await db.task.create({ data: { title: "遗留待办", no: 1, projectId: shell.id, reporterId: fx.ids.alice, status: "TODO", priority: "MEDIUM" } });
});

after(async () => {
  globalThis.fetch = realFetch;
  await fx.close();
});

it("首次 loadTablePayload 触发迁移：遗留任务变成 TSK-n 独立任务，壳项目被移除", async () => {
  const user: BaseUser = { id: fx.ids.alice, name: "alice", departmentId: null, dataScopes: { ...DEFAULT_DATA_SCOPES, pms: "SELF" }, permissions: ["pms:view"] };
  const ctx: BaseContext = { client: db, user };
  await loadTablePayload(ctx, "pms", "task");

  const task = await db.task.findFirst({ where: { title: "遗留待办" } });
  assert.ok(task);
  assert.equal(task!.projectId, null, "任务应迁出壳项目");
  assert.equal(await db.project.count({ where: { code: `TODO-${fx.ids.alice}` } }), 0, "壳项目应被删除");

  const page = await queryRows(ctx, "pms", "task", { filters: [{ propertyId: "sys_title", operator: "equals", value: "遗留待办" }] });
  assert.equal(page.rows.length, 1);
  assert.match(page.rows[0].code ?? "", /^TSK-\d+$/);
});

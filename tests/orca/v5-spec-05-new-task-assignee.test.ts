// OA × Orca v5 #5「普通成员新建任务时负责人只能是自己或留空」：
// 普通成员新建任务：负责人留空 / 设为自己 → 成功；设为他人或 Bot → 403（PmsForbiddenError）且任务未被创建（经该成员与项目管理者的任务列表确认）。
// 项目管理者可设为任何项目成员或自己可用的 Bot；协作人由任务负责人与项目管理者安排。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  createTaskAs,
  createUser,
  enableOrcaAndPms,
  grantAs,
  mustCreateTask,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  updateTaskAs,
  type OwnerBot,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { PmsForbiddenError } from "@/lib/pms/access";
import * as pms from "@/lib/pms/service";
import { queryRows } from "@/lib/base/server/service";
import { runTaskCreateWithOrcaTakeover, runTaskWriteWithOrcaTakeover } from "@/lib/orca/task-takeover";

let projectManager: V5User;
let memberA: V5User;
let memberB: V5User;
let project: SeededProject;
let bot: OwnerBot;
let titleSeq = 0;
const nextTitle = (label: string) => `${label}-${++titleSeq}`;

/** 项目任务列表（任务中心 / 项目多维表格的同一服务入口）：标题 → 负责人 */
async function taskList(viewer: V5User): Promise<Map<string, string | null>> {
  const page = await queryRows({ client: db, user: await actorOf(viewer) }, "pms", "task", { scope: { projectId: project.id }, limit: 200 });
  return new Map(page.rows.map((r) => [String(r.properties.sys_title), (r.properties.sys_assignee as string | null | undefined) ?? null]));
}

async function expectForbidden(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (err: unknown) => err instanceof PmsForbiddenError && err.status === 403);
}

/** 新建任务的服务层入口（与 PMS 新建任务动作同一包装：写锁 + Bot 接手） */
async function createViaService(actor: V5User, input: pms.TaskInput) {
  const user = await actorOf(actor);
  return runTaskCreateWithOrcaTakeover(db, user, (tx) => pms.createTask(tx, user, project.id, input));
}

async function updateViaService(actor: V5User, taskId: string, input: pms.TaskInput) {
  const user = await actorOf(actor);
  return runTaskWriteWithOrcaTakeover(db, user, () => db.$transaction((tx) => pms.updateTask(tx, user, taskId, input)));
}

before(async () => {
  await enableOrcaAndPms();
  projectManager = await createUser("项目管理者");
  memberA = await createUser("成员甲");
  memberB = await createUser("成员乙");
  const node = await registerOwnerNode(memberA);
  bot = node.bots.mimo;
  await grantAs(memberA, bot.id, projectManager, "USE");
  project = await seedProject(projectManager, [
    { user: memberA, role: "member" },
    { user: memberB, role: "member" },
  ]);
  await seedProjectBinding(project, node);
  const added = await addBotMember(projectManager, project.id, bot.id);
  assert.equal(added.status, 200, added.text);
});

describe("#5 普通成员新建任务", () => {
  it("负责人留空：成功，自己与项目管理者的任务列表都能看到", async () => {
    const title = nextTitle("成员留空");
    const res = await createTaskAs(memberA, project.id, { title });
    assert.ok(res.ok, res.ok ? "" : res.error);
    assert.equal((await taskList(memberA)).get(title), null);
    assert.equal((await taskList(projectManager)).get(title), null);
  });

  it("负责人设为自己：成功，负责人是自己", { todo: "#5 普通成员新建任务负责人" }, async () => {
    const title = nextTitle("成员设自己");
    const res = await createTaskAs(memberA, project.id, { title, assigneeId: memberA.id });
    assert.ok(res.ok, res.ok ? "" : `${res.code ?? ""} ${res.error}`);
    assert.equal((await taskList(memberA)).get(title), memberA.id);
    assert.equal((await taskList(projectManager)).get(title), memberA.id);
  });

  it("负责人设为他人：403（PmsForbiddenError），任务未被创建", async () => {
    const title = nextTitle("成员设他人");
    await expectForbidden(createViaService(memberA, { title, assigneeId: memberB.id }));
    assert.equal((await taskList(memberA)).has(title), false);
    assert.equal((await taskList(projectManager)).has(title), false);
  });

  it("负责人设为 Bot（项目里的私有 Bot）：403，任务未被创建", async () => {
    const title = nextTitle("成员设Bot");
    await expectForbidden(createViaService(memberA, { title, assigneeId: bot.virtualUserId }));
    assert.equal((await taskList(memberA)).has(title), false);
    assert.equal((await taskList(projectManager)).has(title), false);
  });
});

describe("#5 项目管理者新建任务", () => {
  it("负责人可设为任何项目成员", async () => {
    for (const assignee of [memberA, memberB, projectManager]) {
      const title = nextTitle(`管理者设${assignee.name}`);
      const res = await createTaskAs(projectManager, project.id, { title, assigneeId: assignee.id });
      assert.ok(res.ok, res.ok ? "" : res.error);
      assert.equal((await taskList(projectManager)).get(title), assignee.id);
    }
  });

  it("负责人可设为自己可用的 Bot（被授权），Bot 自动接手", async () => {
    const title = nextTitle("管理者设Bot");
    const created = await mustCreateTask(projectManager, project.id, { title, assigneeId: bot.virtualUserId });
    assert.equal(created.takeover[0]?.status, "dispatched");
    assert.equal((await taskList(projectManager)).get(title), bot.virtualUserId);
  });
});

describe("#5 协作人：任务负责人与项目管理者安排", () => {
  it("任务负责人可增删自己任务的协作人", async () => {
    const created = await mustCreateTask(projectManager, project.id, { title: nextTitle("负责人管协作"), assigneeId: memberA.id });
    const add = await updateTaskAs(memberA, created.id, { collaboratorIds: [memberB.id] });
    assert.ok(add.ok, add.ok ? "" : add.error);
    const remove = await updateTaskAs(memberA, created.id, { collaboratorIds: [] });
    assert.ok(remove.ok, remove.ok ? "" : remove.error);
  });

  it("普通成员不能修改不是自己负责的任务的协作人：403", async () => {
    const created = await mustCreateTask(projectManager, project.id, { title: nextTitle("他人任务协作"), assigneeId: memberA.id });
    await expectForbidden(updateViaService(memberB, created.id, { collaboratorIds: [memberB.id] }));
  });

  it("普通成员不能变更负责人：403，负责人不变", async () => {
    const title = nextTitle("改负责人");
    const created = await mustCreateTask(projectManager, project.id, { title, assigneeId: memberA.id });
    await expectForbidden(updateViaService(memberB, created.id, { assigneeId: memberB.id }));
    assert.equal((await taskList(projectManager)).get(title), memberA.id);
  });

  it("项目管理者可为任何任务增删协作人", async () => {
    const created = await mustCreateTask(projectManager, project.id, { title: nextTitle("管理者管协作"), assigneeId: memberA.id });
    const add = await updateTaskAs(projectManager, created.id, { collaboratorIds: [memberB.id] });
    assert.ok(add.ok, add.ok ? "" : add.error);
  });
});
